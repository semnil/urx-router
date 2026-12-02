#!/usr/bin/env python3
"""Validate a URX Router plan and turn it into a shareable ?plan= URL.

This mirrors the app exactly so that "the script says OK" implies "URX Router
loads the plan as authored":

- the text is read by the JSON grammar the app's JSON.parse reads, so a document
  carrying NaN, Infinity or -Infinity — or anything else that is not JSON — is refused
  (notPlanFile) as the app refuses it,
- the document gate matches core/plan.ts `deserializeDocument` plus the model
  check the app runs right after it: a file refused there never reaches the
  routing check (notPlanFile / planVersionUnsupported / unknownModel), and a
  malformed wire, node-param value, name / colour / note, hidden-or-collapsed id
  or position is silently DROPPED rather than refused, so those are reported as
  warnings — the plan loads, just not as written,
- validation matches core/routing.ts `validatePlan` (noRule / singleInput /
  monoPairOnly / duplicate / laneShape — a wire's `lanes`, the L and R halves of a
  receiver it feeds, checked against models.json `laneSources`, which also lists the
  routes only a lane takes: a MONO IN pair's second channel into a record track
  pair, `noRule` as a plain wire), and a wire whose
  `lanes` is not an object naming L and / or R is dropped like a mistyped param,
- a receiver the unit never leaves without a source (STREAMING — models.json
  `requiredSources`) that the document gives no wire is completed on load with the
  model's default source (core/plan-validate.ts `requiredSourceProblems`), which is
  reported as a warning — the plan loads, with a wire it did not name,
- a fixed send into a MIX or FX bus the document lists without a level is given 0 dB on
  load, the level the write sends for it (core/plan-validate.ts `sendLevelProblems`), which
  is reported as a warning — the plan loads with a level it did not write,
- a channel's +48V / A.Gain / Clip Safe / HI-Z / D.Gain, which the unit keeps on the MIC/LINE
  jack or the digital source rather than on the channel, is moved on load onto the jack or
  source the channel's index addressed (models.json `inputStage`; core/plan.ts
  `migrateInputStage`), and an input-stage key that addresses nothing on this model is
  dropped — each reported as a warning, and every check below reads the plan as the move
  leaves it,
- a STEREO-linked pair whose members disagree about a value the pair holds once has the
  primary's values copied onto the secondary on load (core/plan-validate.ts
  `linkedPairProblems`), which is reported as a warning — a document naming only the
  primary loads with the secondary holding the primary's values,
- a send into a MIX bus whose Pan Link is on takes its source's own pan / balance on
  load (core/plan-validate.ts `linkedSendPanProblems`) wherever the document gives it
  another, which is reported as a warning — the plan loads with the pan the unit
  holds there rather than the one it wrote,
- an M.B.Comp whose 1-knob is on and whose Attacks, Bypasses, Release, crossovers or Out Gain
  are not the type's own values (models.json `insertFxParamSpace[...].driven.fixed`) is set to
  them on load (core/plan-validate.ts `mbcOneKnobProblems`), which is reported as a warning,
- a COMP whose 1-knob is on and whose attack, release or Auto Makeup is not the value the
  unit gives it when the knob is switched on (models.json `compOneKnob`) is set to that value
  on load (core/plan-validate.ts `compOneKnobProblems`), which is reported as a warning — the
  plan loads with the values the unit holds there rather than the ones it wrote,
- an on/off written as a number where the model's factory values hold an on/off
  (models.json `booleanLeaves`) is converted on load to on, or to off for 0
  (core/plan-validate.ts `booleanParamProblems`), which is reported as a warning —
  every other check reads the plan as that conversion leaves it,
- a value whose kind is not the factory value's at its path (models.json `factory`) —
  an on/off or a group where a number belongs, a group where an on/off belongs, a
  scalar where a group belongs — is dropped on load (core/plan-validate.ts
  `paramRangeProblems`) and the factory value filled in, which is reported as a
  warning,
- a node colour that is not one of the unit's palette colours or its Off (models.json
  `colors`) is dropped on load (core/plan-validate.ts `nodeColorProblems`), and a
  colourable node left without one is given its factory colour (models.json
  `factory.nodeColors`; `completeNodeColors`), which the write sends — both reported as
  warnings,
- a nameable node the document leaves unnamed is given its factory name on load
  (models.json `factory.nodeNames`; core/plan-validate.ts `completeNodeNames`), and the
  write sends it, which is reported as a warning,
- a `sampleRate` the unit does not run at loads as the default rate, and a recorder Track
  Count above the ceiling at the rate the plan loads at is lowered to it (models.json
  `rates`), and a version-1 document's FX parameters stored under their old shared names
  are renamed (models.json `fxChannels[...].legacyRenames`) before every check below reads
  them — each reported as a warning,
- every node-param leaf the write bounds (models.json `leafRules`, and the insert-FX
  engine slots of `insertFxParamSpace`) is bounded on load to the value the write
  sends (core/plan-validate.ts `paramRangeProblems`), which is reported as a
  warning, and
- the URL encoding matches core/plan.ts `encodePlanParam` ("z" + URL-safe base64
  of the raw-deflated UTF-8 JSON, padding stripped), read back by `?plan=` on
  startup; the JSON it deflates is the document's own text, so the link carries
  each number as the file spells it. Compression keeps full plans inside GitHub Pages' ~8 KB URL limit;
  the app also still decodes the legacy uncompressed base64 form.

Routing ground truth lives in scripts/models.json (extracted from the device
model). Only routes listed there are legal.

Usage:
  python plan_tool.py validate <plan.json>
  python plan_tool.py url <plan.json> [--base https://urx-router.semnil.com/]

Exit code is non-zero when the plan has hard validation problems, so the skill
can branch on it. Warnings (a dropped wire or value, a wire the load adds, a
send level the load completes, a linked pair the load aligns, a linked send pan
the load sets, an on/off the load converts, a misplaced Ducker
param, raw-encoded params, a destructive effect selector, a contended insert-FX
slot)
are advisory and never fail the plan — but they all mean something worth telling
the user.
"""

import argparse
import base64
import copy
import json
import math
import os
import re
import sys
import zlib
from fractions import Fraction

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS_PATH = os.path.join(HERE, "models.json")
DEFAULT_BASE = "https://urx-router.semnil.com/"
PLAN_FORMAT = "urx-router-plan"
PLAN_VERSION = 7

SINGLE_INPUT_KINDS = {"source", "patch", "key", "record"}
KNOWN_KINDS = {"source", "patch", "send", "sendSwitch", "key", "record"}
# A wire's `lanes` names the receiver's halves it feeds (core/plan.ts `LANE_SIDES`), each with the
# part of its source it takes (`LANE_SOURCES`): the source's L or R side, or M for a mono channel.
LANE_SIDES = ("L", "R")
LANE_SOURCES = ("L", "R", "M")


def load_models():
    with open(MODELS_PATH, encoding="utf-8") as fh:
        return json.load(fh)


def rule_index(model):
    """Map (from, to) -> rule kind, and the set of single-input destinations."""
    by_pair = {}
    for frm, to, kind, _fixed in model["rules"]:
        by_pair[(frm, to)] = kind
    return by_pair


def node_of(ref):
    """The node id of a `node:port` ref (core/models `parseRef`)."""
    return ref.rsplit(":", 1)[0]


def mono_pairs_into(model, by_pair, to):
    """The mono pairs `to` takes as two wires, primary first: every channelPairs entry
    both of whose channels have a `patch` rule into it (core/routing.ts `monoPairsInto`).
    Only an output patch (USB, MAIN or LINE OUT) has channel patch rules, so every other
    receiver takes none."""
    return [
        (a, b)
        for a, b in model.get("channelPairs", [])
        if by_pair.get((f"{a}:out", to)) == "patch" and by_pair.get((f"{b}:out", to)) == "patch"
    ]


def is_mono_pair(pairs, froms):
    """Whether the wires from `froms` are exactly the two channels of one of `pairs`,
    in either order (core/routing.ts `monoPairOf`)."""
    if len(froms) != 2:
        return False
    x, y = (node_of(f) for f in froms)
    return any({x, y} == {a, b} and x != y for a, b in pairs)


def receiver_kind(by_pair, to):
    """The kind of the routes into `to`, which every rule into one input shares."""
    return next((kind for (_frm, rto), kind in by_pair.items() if rto == to), None)


def collapse_lanes(model, by_pair, to, wires):
    """Whether the lanes on `wires` into `to` spell a shape a plan holds as ordinary wires
    (core/routing.ts `collapseLanes`): one wire with L on L and R on R; a mono channel's M on both
    halves of a USB or an analog output; or a MONO IN pair's primary on L and its partner on R, each
    M — at a USB output the pair's two wires, at a record track pair the primary's one wire, the
    record list naming the pair by it. At a record pair a mono channel on both tracks is not one."""
    record = receiver_kind(by_pair, to) == "record"
    if len(wires) == 1:
        lanes = wires[0].get("lanes") or {}
        pair = (lanes.get("L"), lanes.get("R"))
        return pair == ("L", "R") or (not record and pair == ("M", "M"))
    if len(wires) != 2:
        return False
    left = next((c for c in wires if "L" in (c.get("lanes") or {}) and "R" not in c["lanes"]), None)
    right = next((c for c in wires if "R" in (c.get("lanes") or {}) and "L" not in c["lanes"]), None)
    if left is None or right is None or left["lanes"]["L"] != "M" or right["lanes"]["R"] != "M":
        return False
    first = node_of(left["from"])
    second = node_of(right["from"])
    if record:
        return (first, second) in [tuple(p) for p in model.get("channelPairs", [])] and by_pair.get(
            (left["from"], to)
        ) == "record"
    return any((a, b) == (first, second) for a, b in mono_pairs_into(model, by_pair, to))


def lane_problems(model, by_pair, kept):
    """The wires refused because the lanes into their receiver cannot be held (core/routing.ts
    `validatePlan`, reason laneShape), every wire into such a receiver: lanes on a receiver
    models.json `laneSources` does not name, a wire beside them carrying none, a half fed twice,
    a part the source is not listed with there, or lanes spelling an ordinary shape."""
    lane_sources = model.get("laneSources") or {}
    laned = []
    for c in kept:
        if "lanes" in c and c["to"] not in laned:
            laned.append(c["to"])
    problems = []
    for to in laned:
        wires = [c for c in kept if c["to"] == to]
        fits = to in lane_sources and not collapse_lanes(model, by_pair, to, wires)
        fed = set()
        for c in wires:
            lanes = c.get("lanes")
            if lanes is None:
                fits = False
            parts = lane_sources.get(to, {}).get(c["from"])
            for side in LANE_SIDES:
                part = (lanes or {}).get(side)
                if part is None:
                    continue
                if side in fed or (parts is not None and part not in parts):
                    fits = False
                fed.add(side)
        if not fits:
            problems.extend(("laneShape", c["from"], to) for c in wires)
    return problems


def is_number(v):
    """A finite JSON number. Booleans are JSON numbers to Python, not to the app."""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def wire_dropped(conn):
    """Why the app's loader would drop this wire, or None when it keeps it. It
    trusts only string from/to, a known kind and well-typed params; a dropped wire
    loads as if it had never been authored, so the routing silently misses it."""
    if not isinstance(conn.get("from"), str) or not isinstance(conn.get("to"), str):
        return "from / to must be strings"
    if conn.get("kind") not in KNOWN_KINDS:
        return f"unknown kind {conn.get('kind')!r}"
    if "lanes" in conn:
        lanes = conn["lanes"]
        if (
            not isinstance(lanes, dict)
            or not lanes
            or any(k not in LANE_SIDES for k in lanes)
            or any(not isinstance(v, str) or v not in LANE_SOURCES for v in lanes.values())
        ):
            return 'lanes must be an object naming "L" and / or "R", each "L", "R" or "M"'
    if "params" not in conn:
        return None
    params = conn["params"]
    # A JSON null is not absence to the app: it is a value that is not an object.
    if params is None:
        return "params is null, which is not an object — omit the key for a wire with no params"
    if not isinstance(params, dict):
        return "params must be an object"
    for key in ("level", "pan"):
        if key in params and not is_number(params[key]):
            return f"{key} must be a number"
    if "tap" in params and params["tap"] not in ("pre", "post"):
        return 'tap must be "pre" or "post"'
    for key in ("on", "oscL", "oscR"):
        if key in params and not isinstance(params[key], bool):
            return f"{key} must be true or false"
    return None


def validate(plan, models):
    """Return (problems, warnings). problems are hard (block load); warnings are
    advisory. problems entries are (reason, from, to)."""
    problems = []
    warnings = []

    if not isinstance(plan, dict):
        return [("notPlanFile", "the document is not a JSON object", "")], warnings

    # Document gate: the app refuses these before it ever looks at the routing.
    if plan.get("format") != PLAN_FORMAT:
        problems.append(("notPlanFile", f"format {plan.get('format')!r} (expected {PLAN_FORMAT!r})", ""))
    version = plan.get("version")
    if is_number(version) and version > PLAN_VERSION:
        problems.append(("planVersionUnsupported", f"version {version} (this build reads {PLAN_VERSION})", ""))

    model_id = plan.get("modelId")
    if model_id not in models:
        problems.append(("unknownModel", str(model_id), ""))
        return problems, warnings
    model = models[model_id]
    by_pair = rule_index(model)
    nodes = model["nodes"]

    # The input stage moves first: the app runs it inside the document read, ahead of every
    # repair below.
    if isinstance(plan.get("nodeParams"), dict):
        migrated, rewrites = migrate_input_stage(plan["nodeParams"], model)
        warnings.extend(rewrites)
        plan = {**plan, "nodeParams": migrated}

    conns = plan.get("connections")
    if conns is not None and not isinstance(conns, list):
        warnings.append("connections is not an array — the app loads the plan with no wires at all")
    # The loader filters the wire list before the routing check runs, so a wire it
    # drops is warned about and then left out of the checks below, exactly as the
    # app sees it (a dropped wire is missing routing, not illegal routing).
    kept = []
    for c in conns if isinstance(conns, list) else []:
        dropped = wire_dropped(c) if isinstance(c, dict) else "a connections entry must be an object"
        if dropped is None:
            kept.append(c)
        else:
            label = f"{c.get('from')} -> {c.get('to')}" if isinstance(c, dict) else repr(c)
            warnings.append(f"connection {label}: the app drops this wire on load — {dropped}")

    incoming = {}
    for c in kept:
        incoming.setdefault(c["to"], []).append(c["from"])
    # A receiver whose wires carry lanes is asked about its lanes instead of how many wires it
    # holds: two laned wires are two sources on two halves (core/routing.ts `validatePlan`).
    laned = {c["to"] for c in kept if "lanes" in c}

    seen = set()
    for c in kept:
        frm, to, kind = c["from"], c["to"], c["kind"]
        rule_kind = by_pair.get((frm, to))
        # A wire carrying lanes may take a route only a lane takes — a MONO IN pair's second channel
        # into a record track pair, listed in models.json `laneSources` beside the rules' sources.
        if rule_kind is None and "lanes" in c and frm in (model.get("laneSources") or {}).get(to, {}):
            rule_kind = receiver_kind(by_pair, to)
        froms = incoming.get(to, [])
        # A single-input receiver holding more than one wire is refused — except a USB
        # output holding exactly the two channels of one mono pair, which the app writes
        # L = the primary's slot, R = the partner's.
        over = None
        if rule_kind in SINGLE_INPUT_KINDS and len(froms) > 1 and to not in laned:
            pairs = mono_pairs_into(model, by_pair, to) if rule_kind == "patch" else []
            if not pairs:
                over = "singleInput"
            elif not is_mono_pair(pairs, froms):
                over = "monoPairOnly"
        if rule_kind is None:
            problems.append(("noRule", frm, to))
        elif over is not None:
            problems.append((over, frm, to))
        elif kind != rule_kind:
            # Same from/to is legal, but the wrong kind misbehaves in the app even
            # though it would pass the app's structural check. Surface it so the
            # skill can correct the kind.
            warnings.append(f"connection {frm} -> {to}: kind {kind!r} should be {rule_kind!r}")
        key = (frm, to)
        if key in seen:
            problems.append(("duplicate", frm, to))
        seen.add(key)
    problems.extend(lane_problems(model, by_pair, kept))

    # The on/off conversions come first, and every check below reads the document as they leave
    # it — the order the app's load applies them in (core/plan-validate.ts `planProblems`).
    conversions = boolean_param_conversions(plan, model.get("booleanLeaves"))
    for node_id, path, _steps, stored, value in conversions:
        why = f"{stored!r} is a number where an on/off belongs, and is converted to {'on' if value else 'off'}"
        warnings.append(f"node param {node_id}.{path}: the app converts this value on load — {why}")
    view = converted(plan, conversions)

    warnings.extend(required_source_warnings(view, model, kept))
    warnings.extend(send_level_warnings(model, kept))
    pairs = linked_pair_problems(view, model, kept)
    warnings.extend(linked_pair_warnings(pairs))
    paired, paired_kept = paired_view(view, model, kept, pairs)
    warnings.extend(linked_send_pan_warnings(paired, model, paired_kept))
    warnings.extend(comp_one_knob_warnings(paired, model))
    warnings.extend(mbc_one_knob_warnings(paired, model))
    warnings.extend(collection_warnings(view))
    warnings.extend(name_fill_warnings(view, (model.get("factory") or {}).get("nodeNames")))
    warnings.extend(color_warnings(view, model.get("colors"), (model.get("factory") or {}).get("nodeColors")))
    warnings.extend(
        node_param_warnings(
            view,
            nodes,
            model.get("channelPairs"),
            model.get("fxChannels"),
            model.get("insertFxParamSpace"),
            model.get("hiZ"),
            (model.get("factory") or {}).get("nodeParams"),
            model.get("leafRules"),
            version if is_number(version) else PLAN_VERSION,
            model.get("geq"),
        )
    )
    warnings.extend(rate_warnings(view, model.get("rates")))
    problems.extend(insert_fx_pair_problems(view, model.get("channelPairs"), model.get("insertFxParamSpace") or {}))
    problems.extend(insert_fx_layout_problems(view, model))

    return problems, warnings


def leaf_steps(path):
    """`eqBands[0].on` as the keys and indices that reach it: ["eqBands", 0, "on"]."""
    steps = []
    for part in path.split("."):
        m = re.fullmatch(r"([^\[\]]+)((?:\[\d+\])*)", part)
        steps.append(m.group(1))
        steps.extend(int(i) for i in re.findall(r"\[(\d+)\]", m.group(2)))
    return steps


def boolean_param_conversions(plan, boolean_leaves):
    """The on/off leaves the app's load converts (core/plan-validate.ts `booleanParamProblems`): a
    number written where the model's factory values hold an on/off is sent as on unless it is 0,
    and the load writes that on/off. `boolean_leaves` is the `booleanLeaves` entry models.json
    carries. A leaf inside an array the sanitiser drops (one element that is not an object) is not
    reached, since the app no longer holds it. Returns (node, path, steps, stored, value)."""
    node_params = plan.get("nodeParams")
    if not isinstance(node_params, dict):
        return []
    out = []
    for node_id, paths in (boolean_leaves or {}).items():
        params = node_params.get(node_id)
        if not isinstance(params, dict):
            continue
        for path in paths:
            steps = leaf_steps(path)
            holder = params
            for step in steps[:-1]:
                if isinstance(step, int):
                    held = holder if isinstance(holder, list) and all(isinstance(e, dict) for e in holder) else None
                    holder = held[step] if held is not None and step < len(held) else None
                else:
                    holder = holder.get(step) if isinstance(holder, dict) else None
                if holder is None:
                    break
            if not isinstance(holder, dict):
                continue
            value = holder.get(steps[-1])
            if is_number(value):
                out.append((node_id, path, steps, value, value != 0))
    return out


def converted(plan, conversions):
    """The plan as the load leaves it once the on/off conversions are written."""
    if not conversions:
        return plan
    view = copy.deepcopy(plan)
    for node_id, _path, steps, _stored, value in conversions:
        holder = view["nodeParams"][node_id]
        for step in steps[:-1]:
            holder = holder[step]
        holder[steps[-1]] = value
    return view


def required_source_warnings(plan, model, kept):
    """The wires the app's load adds (core/plan-validate.ts `requiredSourceProblems`): a
    receiver the unit never leaves without a source that no kept wire reaches is given the
    model's default source. Any kept wire into it counts, whatever kind it is written under,
    since the load restates the kind; a wire the loader dropped does not. The warning reads
    the same for every document, scene-scoped or not."""
    held = {c["to"] for c in kept}
    out = []
    for to, frm in (model.get("requiredSources") or {}).items():
        if to in held:
            continue
        label = model["nodes"].get(node_of(to), {}).get("label", node_of(to))
        why = f"the unit never leaves {label} without a source, and the document gives it none"
        out.append(f"connection {frm} -> {to}: the app adds this wire on load — {why}")
    return out


def send_level_warnings(model, kept):
    """The send levels the app's load completes (core/plan-validate.ts `sendLevelProblems`): a
    fixed send into a MIX or FX bus (models.json `rackSends`) the document lists with no level is
    given 0 dB, the level the write sends for it. A main path into STEREO is not one. The pair
    decides, whatever kind the wire is written under, since the load restates the kind; a wire
    the loader dropped is not asked."""
    sends = set(model.get("rackSends") or [])
    out = []
    for c in kept:
        if f"{c['from']} -> {c['to']}" not in sends or (c.get("params") or {}).get("level") is not None:
            continue
        why = "the document lists it without one, and 0 dB is the level a write sends for it"
        out.append(f"connection {c['from']} -> {c['to']}: the app sets this send's level to 0 on load — {why}")
    return out


def filled(carried, factory):
    """One value as the app's load completes it from the factory value at the same place
    (models/initial-state.ts `mergeUnder`): the document wins at every key, a group recurses, a
    list merges by index, and a scalar where the factory holds a group or a list is replaced by
    it. `carried` is MISSING where the document has nothing there."""
    if carried is MISSING:
        return copy.deepcopy(factory)
    if isinstance(factory, list) and isinstance(carried, list):
        out = [filled(carried[i] if i < len(carried) else MISSING, f) for i, f in enumerate(factory)]
        return out + carried[len(factory):]
    if isinstance(factory, dict) and isinstance(carried, dict):
        out = dict(carried)
        for key, value in factory.items():
            out[key] = filled(carried.get(key, MISSING), value)
        return out
    if isinstance(factory, (dict, list)):
        return copy.deepcopy(factory)
    return carried


def js_equal(a, b):
    """The app's structural equality (`deepEqual`): an on/off never equals a number, which
    Python's `True == 1` would say it does."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(js_equal(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(js_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, (dict, list)) or isinstance(b, (dict, list)):
        return False
    return a == b


def pair_sends(model, a, b):
    """The fixed sends both members of a pair have into one destination, in the primary's
    rule order, as (primary's from, secondary's from, to)."""
    rules = {(frm, to) for frm, to, kind, fixed in model["rules"] if fixed and kind == "send"}
    return [
        (frm, f"{b}:out", to)
        for frm, to, kind, fixed in model["rules"]
        if fixed and kind == "send" and frm == f"{a}:out" and (f"{b}:out", to) in rules
    ]


def sent_send(model, by_wire, frm, to):
    """A send's params as the write reads them: a listed send's own, an omitted one's seed."""
    spec = model["linkedPairs"]
    listed = by_wire.get((frm, to))
    params = (listed.get("params") or {}) if listed is not None else spec["sendSeeds"].get(f"{frm} -> {to}", {})
    level = params.get("level")
    on = params.get("on")
    pan = params.get("pan")
    return {
        "level": spec["unnamedSendLevel"] if level is None else level,
        "on": True if on is None else on,
        "tap": "pre" if params.get("tap") == "pre" else "post",
        "pan": 0 if pan is None else pan,
    }


def pair_copies(model, key):
    spec = model["linkedPairs"]
    return key not in spec["own"] and key not in spec["insertFx"]


def pair_send_keys(view_np, model, primary):
    bal = view_np.get(primary, {}).get("panBal") if isinstance(view_np.get(primary), dict) else None
    shared_pan = is_number(bal) and bal == model["linkedPairs"]["bal"]
    return ("level", "on", "tap", "pan") if shared_pan else ("level", "on", "tap")


def linked_pair_problems(plan, model, kept):
    """The STEREO-linked pairs whose members disagree (core/plan-validate.ts
    `linkedPairProblems`): a node param the pair holds once, as the fill completes it, or a pair
    of fixed sends into one destination, read the way the write reads them — the pan only in BAL.
    The insert effect is the refusal's. Returns (primary, secondary, keys, sends)."""
    node_params = plan.get("nodeParams")
    node_params = node_params if isinstance(node_params, dict) else {}
    factory = (model.get("factory") or {}).get("nodeParams") or {}
    by_wire = {(c["from"], c["to"]): c for c in kept}
    out = []
    for a, b in model.get("channelPairs") or []:
        if sanitized(node_params, a, "stereoLink") is not True:
            continue
        def done(node_id):
            params = node_params.get(node_id)
            carried = sanitize_record(params) if isinstance(params, dict) else MISSING
            return filled(carried, factory.get(node_id, {}))
        pa, pb = done(a), done(b)
        keys = [
            k
            for k in dict.fromkeys([*pa.keys(), *pb.keys()])
            if pair_copies(model, k) and not js_equal(pa.get(k, MISSING), pb.get(k, MISSING))
        ]
        send_keys = pair_send_keys(node_params, model, a)
        sends = []
        for fa, fb, to in pair_sends(model, a, b):
            sa, sb = sent_send(model, by_wire, fa, to), sent_send(model, by_wire, fb, to)
            if any(not js_equal(sa[k], sb[k]) for k in send_keys):
                sends.append(to)
        if keys or sends:
            out.append((a, b, keys, sends))
    return out


def linked_pair_warnings(problems):
    out = []
    for a, b, keys, sends in problems:
        what = ", ".join([*keys, *(f"send -> {to}" for to in sends)])
        why = "a STEREO-linked pair holds one set of values, the odd channel's"
        out.append(f"node {b}: the app copies {a}'s values onto it on load ({what}) — {why}")
    return out


def paired_view(plan, model, kept, problems):
    """The plan and its kept wires as the linked-pair copy leaves them: the secondary's shared
    node params replaced by the primary's, and each pair of sends' shared params copied, an
    omitted member given its seed."""
    if not problems:
        return plan, kept
    view = copy.deepcopy(plan)
    wires = copy.deepcopy(kept)
    node_params = view.get("nodeParams") if isinstance(view.get("nodeParams"), dict) else {}
    seeds = model["linkedPairs"]["sendSeeds"]
    for a, b, _keys, _sends in problems:
        src = node_params.get(a) if isinstance(node_params.get(a), dict) else {}
        own = node_params.get(b) if isinstance(node_params.get(b), dict) else {}
        merged = {k: v for k, v in own.items() if not pair_copies(model, k)}
        merged.update({k: copy.deepcopy(v) for k, v in src.items() if pair_copies(model, k)})
        node_params[b] = merged
        send_keys = pair_send_keys(node_params, model, a)
        for fa, fb, to in pair_sends(model, a, b):
            find = lambda frm: next((c for c in wires if c["from"] == frm and c["to"] == to), None)
            if find(fa) is None and find(fb) is None:
                continue
            for frm in (fa, fb):
                if find(frm) is None:
                    seed = seeds.get(f"{frm} -> {to}", {})
                    wires.append({"from": frm, "to": to, "kind": "send", **({"params": dict(seed)} if seed else {})})
            ca, cb = find(fa), find(fb)
            params = dict(cb.get("params") or {})
            for k in send_keys:
                value = (ca.get("params") or {}).get(k)
                if value is None:
                    params.pop(k, None)
                else:
                    params[k] = value
            cb["params"] = params
    view["nodeParams"] = node_params
    return view, wires


MIX_BUSES = ("bus.mix1", "bus.mix2")


def linked_send_pan_warnings(plan, model, kept):
    """The send pans the app's load sets (core/plan-validate.ts `linkedSendPanProblems`): while a
    MIX bus's Pan Link is on, the unit holds every send pan into it at its source's own pan /
    balance — the pan on the source's fixed main path into STEREO — and the load sets the
    document's to that value, adding a send the document omits. An absent pan, send or main
    path counts as 0, and so does a wire the loader dropped. Each member of a STEREO-linked
    pair is asked about its own main path."""
    node_params = plan.get("nodeParams")
    node_params = node_params if isinstance(node_params, dict) else {}
    pans = {(c["from"], c["to"]): (c.get("params") or {}).get("pan") for c in kept}
    out = []
    for frm, to, kind, fixed in model["rules"]:
        mix = node_of(to)
        if not fixed or kind != "send" or mix not in MIX_BUSES:
            continue
        if sanitized(node_params, mix, "panLink") is not True:
            continue
        stored = pans.get((frm, to))
        pan = pans.get((f"{node_of(frm)}:out", "bus.stereo:in"))
        pan = 0 if pan is None else pan
        if (0 if stored is None else stored) == pan:
            continue
        label = model["nodes"].get(mix, {}).get("label", mix)
        why = f"{label}'s Pan Link holds it at its source's own PAN / BAL"
        out.append(f"connection {frm} -> {to}: the app sets this send's pan to {pan} on load — {why}")
    return out


def comp_one_knob_warnings(plan, model):
    """The COMP values the app's load sets (core/plan-validate.ts `compOneKnobProblems`): switching
    a COMP's 1-knob on sets its attack, release and Auto Makeup on the unit (models.json
    `compOneKnob.held`), and nothing on the unit moves them while it stays on, so the load sets a
    document's to those values wherever its 1-knob is on. A key the document leaves out, or holds
    as a value of the wrong kind, counts as the factory value the load fills in. A node whose
    `compEqType` is SSMCS carries no COMP, and is not asked."""
    spec = model.get("compOneKnob") or {}
    factory = (model.get("factory") or {}).get("nodeParams") or {}
    node_params = plan.get("nodeParams")
    node_params = node_params if isinstance(node_params, dict) else {}
    out = []
    for node_id in spec.get("nodes", []):
        comp_eq = sanitized(node_params, node_id, "compEqType")
        if not isinstance(comp_eq, bool) and comp_eq == spec.get("ssmcs"):
            continue
        carried = node_params.get(node_id)
        comp = carried.get("comp") if isinstance(carried, dict) else None
        comp = comp if isinstance(comp, dict) else {}
        if comp.get("oneKnob") is not True:
            continue
        filled_comp = (factory.get(node_id) or {}).get("comp") or {}
        for key, value in spec.get("held", {}).items():
            stored = comp.get(key)
            same_kind = isinstance(stored, bool) if isinstance(value, bool) else is_number(stored)
            effective = stored if same_kind else filled_comp.get(key)
            if effective == value and isinstance(effective, bool) == isinstance(value, bool):
                continue
            shown = json.dumps(value)
            label = model["nodes"].get(node_id, {}).get("label", node_id)
            why = f"{label}'s COMP 1-knob is on, and the unit holds {key} at {shown} while it is"
            out.append(f"node param {node_id}.comp.{key}: the app sets this to {shown} on load — {why}")
    return out


def mbc_one_knob_warnings(plan, model):
    """The M.B.Comp values the app's load sets (core/plan-validate.ts `mbcOneKnobProblems`):
    switching the 1-knob on sets each band's Attack and Bypass, the Release, both crossovers and
    the Out Gain to the type's own values, and nothing on the unit moves them while it stays on
    (models.json `insertFxParamSpace[...].driven.fixed`), so the load sets a document's to those
    values wherever the knob is on. A value is read the way the write would send it — rounded and
    held to its slot's window — and a slot the document leaves out, or holds as something other
    than a finite number, counts as the type's own value. Only a node whose menu offers the
    selector is asked, since another node's selector is No Effect to the app."""
    nodes = model.get("nodes") or {}
    space_all = model.get("insertFxParamSpace") or {}
    node_params = plan.get("nodeParams")
    node_params = node_params if isinstance(node_params, dict) else {}
    out = []
    for node_id in nodes:
        carried = node_params.get(node_id)
        if not isinstance(carried, dict) or insert_fx_slot(node_id, carried, nodes) is None:
            continue
        space = space_all.get(str(sanitized(node_params, node_id, "insertFx")))
        if not isinstance(space, dict) or space.get("family") != "mbc":
            continue
        driven = space.get("driven") or {}
        windows = {spec.get("slot"): spec for spec in space.get("slots") or [] if isinstance(spec, dict)}
        params = sanitized_params(carried.get("insertFxParams"))

        def sent(value, spec):
            if not is_number(value):
                return None
            return min(max(js_round(value), spec.get("rawMin")), spec.get("rawMax"))

        gate = driven.get("gate")
        if gate not in windows or (sent(insert_fx_slot_value(params, "mbc", gate), windows[gate]) or 0) == 0:
            continue
        label = nodes.get(node_id, {}).get("label", node_id)
        for slot in driven.get("fixed") or []:
            spec = windows.get(slot)
            if spec is None:
                continue
            value = sent(insert_fx_slot_value(params, "mbc", slot), spec)
            if value is None or value == spec.get("def"):
                continue
            why = f"{label}'s M.B.Comp 1-knob is on, and the unit holds this slot at {spec.get('def')} while it is"
            out.append(f"node param {node_id}.insertFxParams.mbc:{slot}: the app sets this to {spec.get('def')} on load — {why}")
    return out


def is_str(v):
    return isinstance(v, str)


def is_pos(p):
    return isinstance(p, dict) and is_number(p.get("x")) and is_number(p.get("y"))


# The collections the loader validates element by element. An element of the wrong
# type is dropped, exactly like a malformed wire: the plan loads and the entry is
# simply not there. Worth warning about because a generator that writes an object or
# a number here gets no error from the app at all. One row per collection — key,
# container, the word for that container, what an element must be, and why it went —
# so a new collection is a row rather than a fourth loop.
COLLECTIONS = (
    ("nodeNames", dict, "object", is_str, "the value must be a string"),
    ("nodeColors", dict, "object", is_str, "the value must be a string"),
    ("notes", dict, "object", is_str, "the value must be a string"),
    ("hidden", list, "array", is_str, "every element must be a node id string"),
    ("noteCollapsed", list, "array", is_str, "every element must be a node id string"),
    ("positions", dict, "object", is_pos, "both x and y must be finite numbers"),
)


def collection_warnings(plan):
    """The entries the app's loader drops from the element-validated collections. A
    collection that is not the right container at all falls back to empty, which loses
    every entry at once."""
    out = []
    for key, container, word, ok, why in COLLECTIONS:
        v = plan.get(key)
        if v is None:
            continue
        if not isinstance(v, container):
            out.append(f"{key} is not an {word} — the app loads the plan with no {key} at all")
            continue
        entries = v.items() if container is dict else enumerate(v)
        for label, el in entries:
            # The app builds these records key by key and never copies a `__proto__` one, so
            # the entry is gone whatever it holds — a well-formed value included, which is why
            # asking `ok(el)` alone said nothing about it.
            if container is dict and label == "__proto__":
                out.append(f"{key}[{label}]: the app drops this on load — {PROTO_REMOVED}")
                continue
            if not ok(el):
                out.append(f"{key}[{label}]: the app drops this on load — {why}")
    out.extend(name_warnings(plan))
    return out


# The unit's own CH SETTING name screen takes at most 8 CHARACTERS (`ch 1xxxx`), so
# the app cuts a longer name there. Nothing in the protocol enforces it — the broker
# stores a 20-character name and reads it back unchanged — which is why a generated
# name is worth warning about: it loads shortened, silently, and this is the one
# collection entry the loader rewrites instead of dropping.
NODE_NAME_MAX_CHARS = 8


# The code points XML 1.0 refuses, raw or as a reference (core/plan.ts `stripXmlInvalid`): an image
# export serializes every name and note into an SVG, and one of these fails the whole export.
XML_INVALID_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


# The characters the app's `trimEnd` strips: ECMAScript WhiteSpace and LineTerminator. Python's
# bare `rstrip` reads str.isspace instead, which takes U+001C-U+001F and U+0085 and leaves U+FEFF.
JS_WHITESPACE = (
    "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def document_name(value):
    """A node name as the app's load keeps it (core/plan.ts `normalizeDocumentName`): without the
    code points XML refuses, cut to the bound, trailing whitespace stripped."""
    return XML_INVALID_RE.sub("", value)[:NODE_NAME_MAX_CHARS].rstrip(JS_WHITESPACE)


def name_warnings(plan):
    """The names and notes the app rewrites on load (core/plan-validate.ts
    `documentTextProblems`).

    A name takes three rewrites, in this order: the code points XML refuses are removed, the
    rest is cut to the bound, then TRAILING whitespace is stripped. A leading space survives —
    the unit right-aligns its stereo pair labels, so " 5/ 6" is the real name — and the order
    matters, since cutting can land on a space the trim then has to take. A note takes the
    first alone.
    """
    out = []
    notes = plan.get("notes")
    for node_id, value in (notes.items() if isinstance(notes, dict) else []):
        if node_id != "__proto__" and isinstance(value, str) and XML_INVALID_RE.search(value):
            out.append(
                f"notes[{node_id}]: the app removes the control characters from this note on load — "
                "an image export cannot carry them"
            )
    names = plan.get("nodeNames")
    if not isinstance(names, dict):
        return out
    for node_id, value in names.items():
        if not isinstance(value, str) or node_id == "__proto__":
            continue
        if XML_INVALID_RE.search(value):
            out.append(
                f"nodeNames[{node_id}]: the app removes the control characters from this name on load — "
                "an image export cannot carry them"
            )
            value = XML_INVALID_RE.sub("", value)
        size = len(value)
        if size > NODE_NAME_MAX_CHARS:
            out.append(
                f"nodeNames[{node_id}]: the app cuts this to {NODE_NAME_MAX_CHARS} characters on load "
                f"({size} given) — the unit's own name screen takes no more"
            )
        cut = value[:NODE_NAME_MAX_CHARS]
        if cut != cut.rstrip(JS_WHITESPACE):
            out.append(
                f"nodeNames[{node_id}]: the app strips the trailing whitespace from this on load — "
                "the unit STORES a trailing space rather than padding it away, while every path that "
                "reads a name back trims one off, so a plan keeping one is re-sent on every sync"
            )
    return out


def name_fill_warnings(plan, factory_names):
    """The names the app's load supplies (core/plan-validate.ts `completeNodeNames`): every
    nameable node — the ones models.json `factory.nodeNames` carries — that the document leaves
    unnamed is given its factory name, and the write sends it. Unnamed is no entry, an entry
    that is not a string, or one the load's own cut and trim leave empty."""
    names = plan.get("nodeNames")
    names = names if isinstance(names, dict) else {}
    filled = []
    for node_id in factory_names or {}:
        value = names.get(node_id)
        if not isinstance(value, str) or not document_name(value):
            filled.append(node_id)
    if not filled:
        return []
    return [
        "nodeNames: the app gives the nodes this plan leaves unnamed their factory names on load, "
        f"and the write sends them ({', '.join(filled)})"
    ]


def is_plan_color(value, colors):
    """The app's admission rule for a node colour (core/control/params.ts `isPlanColor`): one of
    the unit's palette hexes, compared without case, or its Off spelling — models.json `colors`."""
    if not isinstance(value, str):
        return False
    return value == colors["off"] or value.lower() in {hex_.lower() for hex_ in colors["palette"]}


def color_warnings(plan, colors, factory_colors):
    """The colours the app's load drops and supplies (core/plan-validate.ts `nodeColorProblems` and
    `completeNodeColors`): a string that is no plan colour is dropped, and every colourable node —
    the ones models.json `factory.nodeColors` carries — left without one is given its factory
    colour, which the write sends. A value that is not a string is the document sanitiser's, which
    `collection_warnings` reports; it leaves the node without a colour all the same."""
    if not colors:
        return []
    entries = plan.get("nodeColors")
    entries = entries if isinstance(entries, dict) else {}
    out = []
    for node_id, value in entries.items():
        if node_id == "__proto__" or not isinstance(value, str) or is_plan_color(value, colors):
            continue
        out.append(
            f"nodeColors[{node_id}]: the app drops this colour on load — {value!r} is not one of the "
            f"unit's palette colours ({', '.join(colors['palette'])}) or {colors['off']!r}"
        )
    filled = [n for n in factory_colors or {} if not is_plan_color(entries.get(n), colors)]
    if filled:
        out.append(
            "nodeColors: the app gives the colourable nodes this plan leaves without a colour their "
            f"factory colours on load, and the write sends them ({', '.join(filled)})"
        )
    return out


# Node-param sections carrying the DEVICE's own internal units — what the app
# captures when it reads a unit, not a scale a value can be authored on. A
# hand-written number lands wherever that raw value sits on the device curve;
# recommend leaving them out (the device keeps its own value) or dialing the effect
# in on the unit and fetching. Routing and human-readable scalars are unaffected.
#
# `fxEffect` is NOT in this table: it writes the selector and every slot of the resolved
# type whenever the section is present, so a partial omission preserves nothing there.
# Its own advisory is emitted below.
#
# For the two that ARE here, this tool does NOT say whether omitting a key keeps the
# unit's value, and the omission is the point. What it carries is routing plus the
# insert-FX param space (`insertFxParamSpace`), and no model of the write path beyond it,
# and the answer depends on things only that path knows: whether the
# channel is in the mode that sends SSMCS at all, which effect family the selector names
# (a slot keyed under another family is never sent), what the loader normalizes a bare
# slot number into, and which slots the unit recomputes for itself. A conditional version
# of this advice was written and reverted — three of its branches contradicted the app
# they described, because reproducing those conditions here is a second implementation of
# the emitter that drifts from it silently. Say what is true without one: verify on the
# device, or dial it in on the unit and fetch the plan back.
RAW_PARAM_KEYS = {
    "ssmcs": "SSMCS channel strip (raw curve values)",
    "insertFxParams": "insert-FX engine parameters (raw slot values)",
}
RAW_ADVICE = (
    "verify on the device, or have the user dial it in on the unit and fetch the plan back. "
    "Omitting a key is NOT a way to keep the unit's value — the app completes a loaded document "
    "from the model's factory values, so an omitted key goes out like any other"
)


# Effect type selectors. Writing one makes the device refill that effect's whole
# parameter array with the new type's factory defaults, and selecting the previous
# type back only refills it with that type's defaults — the user's values are gone.
# Author one only when the user asked to change the effect.
SELECTOR_KEYS = {
    "insertFx": "selecting an insert effect",
    "fxEffect.type": "selecting an FX type",
}


# Ducker settings live on the ducker node itself (kind "ducker", e.g.
# out.ducker1), not on the channel it ducks; a channel id carrying them loads
# without complaint but has no effect.
DUCKER_KEYS = ("duckerOn", "ducker")


# Insert-FX resource slots. The user guide's Effect list column "Number of
# simultaneous uses" reads 1 slot per FAMILY, device-wide: the four guitar amps
# share one slot across the MONO IN channels, Pitch Fix another, the two
# companders a third ("cannot be inserted into two mono channels"), and on the
# output side the Multi-Band Compressor and the companders share a single slot
# across every MIX / STEREO output. Two nodes selecting into one slot is a plan
# the device cannot run; the app warns about it on load.
# Input effects belong to the MONO IN channels only (stereo channels have no
# insert FX, so an insertFx there claims nothing); the output table applies to the
# STEREO master and the two MIX buses. The compander values (1793 / 1794) appear
# in both tables and land in a different slot depending on which side they are on.
INSERT_FX_SLOTS = {
    256: "guitar amp",
    257: "guitar amp",
    258: "guitar amp",
    259: "guitar amp",
    512: "Pitch Fix",
    1793: "compander",
    1794: "compander",
}
OUTPUT_INSERT_FX_SLOTS = {1792: "output dynamics", 1793: "output dynamics", 1794: "output dynamics"}
OUTPUT_INSERT_FX_NODES = ("bus.stereo", "bus.mix1", "bus.mix2")
STEREO_CHANNEL_RE = re.compile(r"^ch_\d+_\d+$")
# The comp/EQ order that routes a channel through the SSMCS strip (params.ts COMP_EQ_SSMCS).
COMP_EQ_SSMCS = 1


def insert_fx_slot(node_id, params, nodes):
    """The device-wide 1-of slot this node's insert-FX selection claims, or None
    when it claims nothing (No Effect, an off-menu value, or a node with no insert
    FX at all)."""
    value = params.get("insertFx")
    if not is_number(value):
        return None
    if node_id in OUTPUT_INSERT_FX_NODES:
        return OUTPUT_INSERT_FX_SLOTS.get(value)
    if nodes.get(node_id, {}).get("kind") == "channel" and not STEREO_CHANNEL_RE.match(node_id):
        return INSERT_FX_SLOTS.get(value)
    return None


FACTORY_INSERT_FX = -1
FACTORY_INSERT_FX_ON = False


def pair_of(node_id, pairs):
    """The MONO IN pair `node_id` belongs to, primary first, or None. The pairs come from
    the bundled model data, so this tool does not carry a second copy of which channels
    pair with which."""
    for pair in pairs or []:
        if isinstance(pair, list) and len(pair) == 2 and node_id in pair:
            return pair
    return None


def pair_is_linked(node_id, pairs, node_params):
    """True when `node_id` is on a MONO IN pair whose Signal Type is STEREO. The flag lives
    on the pair's primary, so it is read there whichever member is asked."""
    pair = pair_of(node_id, pairs)
    if pair is None:
        return False
    primary = node_params.get(pair[0])
    return isinstance(primary, dict) and primary.get("stereoLink") is True


def sanitized(node_params, node_id, key):
    """One member's stored value AFTER the app's load-time sanitiser, or None where the key
    is absent or the app drops it. The app keeps a leaf that is a boolean or a finite number
    and drops everything else, so `null` and an omitted key are the same thing to the write
    — comparing the raw JSON instead makes them differ."""
    carried = node_params.get(node_id)
    if not isinstance(carried, dict) or key not in carried:
        return None
    value = carried[key]
    if isinstance(value, bool) or is_number(value):
        return value
    return None


def insert_fx_wire_state(node_params, node_id, param_space):
    """The insert-FX state a write would leave on the unit for one member of a pair, in the
    terms the WIRE sees — the same projection `insertFxWireState` makes in the app, so the
    two agree about which documents differ in a way that matters.

    Stored values answer the wrong question: an off-menu selector and No Effect reach the
    unit as one value, `true` and `1` are one bypass, and a bypass beside No Effect is never
    sent at all. `None` for the engine values means the selector carries no family, which is
    what No Effect is.
    """
    stored = sanitized(node_params, node_id, "insertFx")
    selector = stored if stored in INSERT_FX_SLOTS or stored == FACTORY_INSERT_FX else FACTORY_INSERT_FX
    if stored is None:
        selector = FACTORY_INSERT_FX
    on = sanitized(node_params, node_id, "insertFxOn")
    if on is None:
        on = FACTORY_INSERT_FX_ON
    # `bool(1) is True`, which is the point: the app sends `np.insertFxOn ? 1 : 0`, so every
    # truthy value is one bypass. Python's own `==` would also call `True == 1`, but it calls
    # `1 == 1.0` and `False == 0` too, and none of those is the question being asked.
    wire_on = None if selector == FACTORY_INSERT_FX else bool(on)
    return selector, wire_on, insert_fx_pair_params(node_params, node_id, selector, param_space)


def sanitized_params(params):
    """The engine map as the app's LOADER leaves it: a leaf that is neither a boolean nor a
    finite number is dropped from the document before anything reads it.

    Everything below has to run on this rather than on the raw JSON, and each of the two
    reasons is a way the raw map answers a question the app never asks. A dropped key cannot
    hide the bare key the app would have fallen through to (`{"pitch:16": null, "16": 5}` is
    5 to the app), and it cannot gate anything either (`"pitch:34": "on"` is not a MIDI
    Control that is on — it is a key the loader removed, so the unit drives nothing and the
    Scale is written after all).
    """
    if not isinstance(params, dict):
        return {}
    return {str(k): v for k, v in params.items() if isinstance(v, bool) or is_number(v)}


def insert_fx_slot_value(params, family, slot):
    """One engine slot's value, the way the app reads it: the family-qualified key first, the
    bare slot number second. The loader re-keys a bare slot under the selected family, so the
    two name one value and the qualified one wins. Expects a SANITISED map."""
    for key in (f"{family}:{slot}", str(slot)):
        if key in params:
            return params[key]
    return None


def insert_fx_pair_params(node_params, node_id, selector, param_space):
    """The engine commands a write would send for one member, as (name, slot, value) rows.

    This is the app's own emit rule (`pushInsertFxEffectCommands`), reproduced from the data
    `insertFxParamSpace` carries. Every clause of it decides whether two documents differ in
    a way the unit can tell apart, so leaving one out makes this checker refuse a plan the
    app loads:

    - the value is read under the FAMILY's namespace, bare key second, and a slot holding
      neither is the type's default, which the load fills it with;
    - a value that is not a finite number is not sent at all — a boolean included, since
      `Number.isFinite(true)` is false in the app;
    - what IS sent is the value rounded and bounded to that slot's own range, so two numbers
      past the same end, or rounding to one integer, arrive as one;
    - a slot the unit drives itself is skipped while its gate is on (Pitch Fix clears the
      Scale and the note mask when MIDI Control is switched on, and re-sending the plan's
      copy would put them back) — and the gate is on when the raw the write sends at it is
      not 0, so a gate the write does not send (a boolean) gates nothing;
    - a driver slot goes out under its own command name.

    The emit's mirrored slots are left out: a mirror repeats a value this tuple already
    carries, at a slot the FAMILY decides, so it falls the same way on both members of a pair
    and can move no verdict here.

    "Nothing is sent" has ONE spelling — the empty tuple — whether the selector carries no
    family, the document omits the map, the map is empty, or nothing in it survives. Two
    spellings made an omitted map differ from an empty one, which is a pair the app loads.
    """
    space = param_space.get(str(selector)) if isinstance(param_space, dict) else None
    if not isinstance(space, dict):
        return ()
    family = space.get("family")
    slots = space.get("slots")
    if not isinstance(family, str) or not isinstance(slots, list):
        return ()
    carried = node_params.get(node_id)
    params = sanitized_params(carried.get("insertFxParams") if isinstance(carried, dict) else None)

    def sent(value, spec):
        # The raw the write sends for a stored value (`insertFxSlotRaw`), or None for one it
        # does not send.
        if not is_number(value):
            return None
        return min(max(js_round(value), spec.get("rawMin")), spec.get("rawMax"))

    def written(raw, spec):
        # The raw the unit takes for a sent one: the control package plans an engine value on
        # its write step, the nearest multiple of `step` with a tie going to the lower one
        # (`viaPackageRaw`), where the bundled data gives the slot one.
        step = spec.get("step")
        if raw is None or not isinstance(step, int) or step <= 1:
            return raw
        steps, rest = divmod(raw, step)
        return step * (steps + (1 if rest * 2 > step else 0))

    driven = set()
    gate_spec = space.get("driven")
    if isinstance(gate_spec, dict):
        gate_slot = gate_spec.get("gate")
        gate_window = next((s for s in slots if isinstance(s, dict) and s.get("slot") == gate_slot), None)
        gate = insert_fx_slot_value(params, family, gate_slot)
        # On where the write sends the gate as anything but 0 (`insertFxDriverOn`).
        if gate_window is not None and (sent(gate, gate_window) or 0) != 0:
            driven = {s for s in gate_spec.get("slots") or []}

    out = []
    for spec in slots:
        if not isinstance(spec, dict):
            continue
        slot = spec.get("slot")
        if slot in driven:
            continue
        value = insert_fx_slot_value(params, family, slot)
        # A slot the document leaves out is given its type's default on load
        # (`completeInsertFxParams`), and the write sends that.
        if value is None:
            value = spec.get("def")
        # `Number.isFinite` in the app, which a boolean is not — and `is_number` already
        # draws that line for the same reason, so it is asked rather than re-stated.
        raw = written(sent(value, spec), spec)
        if raw is None:
            continue
        name = "INSERT_FX_DRIVER" if spec.get("driver") else "INSERT_FX_EFFECT"
        out.append((name, slot, raw))
    return tuple(out)


def insert_fx_seeded(params, param_space):
    """The engine keys the app's load adds for a node's selected insert effect
    (core/plan-validate.ts `completeInsertFxParams`): every slot the write can send that the
    sanitised map holds under neither the family's key nor the bare slot number, at the type's
    own default and under the family's key. `params` is one node's; the caller asks only where
    the node's own menu carries the selector."""
    space = param_space.get(str(params.get("insertFx"))) if isinstance(param_space, dict) else None
    if not isinstance(space, dict):
        return []
    family = space.get("family")
    held = sanitized_params(params.get("insertFxParams"))
    return [
        f"{family}:{spec['slot']}"
        for spec in space.get("slots") or []
        if insert_fx_slot_value(held, family, spec["slot"]) is None
    ]


def insert_fx_layout_problems(plan, model):
    """Two holders of one insert-FX engine given effects of different layouts — two guitar amp
    variants on two channels, or an output Compander beside the Multi-band compressor.

    The unit keeps both selectors as written and runs the engine for the one written last, and
    the app's write refuses every value of that engine while it stands, so the app refuses such a
    document at load (core/plan-validate.ts `insertFxLayoutProblems`). Two holders of one engine
    with the same layout stay the slot collision the app only warns about. A linked pair is one
    holder, its primary. The holders, their menus' engines and layouts come from the bundled
    model data (`insertFxHolders`, `insertFxLayouts`); a selector off the holder's menu is No
    Effect, as the app writes it.
    """
    out = []
    node_params = plan.get("nodeParams")
    if not isinstance(node_params, dict):
        return out
    holders = model.get("insertFxHolders") or {}
    layouts = model.get("insertFxLayouts") or {}
    secondary = {
        pair[1]
        for pair in model.get("channelPairs") or []
        if isinstance(pair, list)
        and len(pair) == 2
        and isinstance(node_params.get(pair[0]), dict)
        and node_params[pair[0]].get("stereoLink") is True
    }
    by_engine = {}
    for node_id, domain in holders.items():
        if node_id in secondary:
            continue
        raw = sanitized(node_params, node_id, "insertFx")
        if raw is None or isinstance(raw, bool):
            continue
        entry = (layouts.get(domain) or {}).get(str(int(raw)) if float(raw).is_integer() else str(raw))
        if not isinstance(entry, dict):
            continue
        by_engine.setdefault(entry.get("engine"), []).append((node_id, entry.get("layout"), entry.get("effect")))
    for held in by_engine.values():
        if len({layout for _, layout, _ in held}) > 1:
            out.append(("insertFxLayout", ", ".join(f"{node} {effect}" for node, _, effect in held), ""))
    return out


def insert_fx_pair_problems(plan, pairs, param_space):
    """A STEREO-linked pair whose two members disagree about their one insert effect.

    The unit keeps ONE selector, one bypass and one engine for a linked pair and mirrors a
    write to either member onto the other, so a document giving the two members different
    WRITTEN states describes no state the unit can be in: the app emits both, the unit keeps
    whichever landed last, and its converging write re-sends them to its round limit and
    gives up. The app refuses such a document, so this is a problem rather than a warning.
    """
    out = []
    node_params = plan.get("nodeParams")
    if not isinstance(node_params, dict):
        return out
    for pair in pairs or []:
        if not (isinstance(pair, list) and len(pair) == 2):
            continue
        primary = node_params.get(pair[0])
        if not (isinstance(primary, dict) and primary.get("stereoLink") is True):
            continue
        a = insert_fx_wire_state(node_params, pair[0], param_space)
        b = insert_fx_wire_state(node_params, pair[1], param_space)
        keys = [k for k, x, y in zip(("insertFx", "insertFxOn", "insertFxParams"), a, b) if x != y]
        if keys:
            out.append(("insertFxPair", f"{pair[0]} / {pair[1]}: {', '.join(keys)}", ""))
    return out


def fx_admitted(spec, value):
    """The nearest value an FX control admits, which is the value the write will send.

    The admitted set is the CONTROL's, not a window: a toggle takes 0 and 1 with no bounds
    written down, a select takes its option values, and only a slider has a range. Bounding
    everything against a range instead left 2 on a two-state control and a value past a
    menu's last option on the menu — the app's own note on `paramRangeProblems`.

    Rounded first, by the same rule every control there uses, so a value halfway between two
    settings resolves the same way whichever control holds it. That rule is JavaScript's
    `Math.round`: the nearest integer, with a TIE going to +infinity, so -2.5 is -2 and not
    -3. Written with a sign branch it rounds away from zero on the negative side, which the
    three keys with a negative rawMin (the two delay feedbacks and Rev-R3's) then disagree
    with the app about at every half-integer.

    Spelled as the tie rather than as floor(x + 0.5), which is NOT the same function: adding
    0.5 rounds a second time, and at the largest double below a half that carry takes the sum
    to exactly 1.0 — so 0.49999999999999994 goes to 1 while `Math.round` gives 0.
    """
    floor = math.floor(value)
    v = floor if value - floor < 0.5 else floor + 1
    control = spec.get("control")
    if control == "toggle":
        return 0 if v <= 0 else 1
    if control == "select":
        options = sorted(spec.get("options") or [])
        if not options:
            return v
        # The TOP is answered before any distance is measured, as the app does: every
        # distance from a far-outside value is the same double, so a nearest-of search would
        # keep whichever option it started with.
        if v >= options[-1]:
            return options[-1]
        return min(options, key=lambda o: (abs(o - v), o))
    lo, hi = spec.get("rawMin"), spec.get("rawMax")
    if lo is not None and v < lo:
        return lo
    if hi is not None and v > hi:
        return hi
    return v


def legacy_fx_renamed(fx, channel):
    """One FX channel's effect section as a version-1 document's load leaves it
    (core/control/fx-effect.ts `migrateFxEffectParams`), and the renames it took: each parameter
    stored under its old shared name moves to the name the build reads, from models.json
    `fxChannels[...].legacyRenames` for the type the section resolves to — its `type` where the
    channel's menu offers it, the channel's `defaultType` otherwise. A key already held under the
    new name keeps that value, and the old one goes either way."""
    params = fx.get("params")
    if not isinstance(params, dict) or not isinstance(channel, dict):
        return fx, []
    stored = fx.get("type")
    resolved = stored if is_number(stored) and stored in (channel.get("types") or []) else channel.get("defaultType")
    if not is_number(resolved):
        return fx, []
    pairs = (channel.get("legacyRenames") or {}).get(str(int(resolved))) or []
    moved = dict(params)
    renamed = []
    for old, new in pairs:
        if old not in moved:
            continue
        if new not in moved:
            moved[new] = moved[old]
        del moved[old]
        renamed.append((old, new))
    return ({**fx, "params": moved} if renamed else fx), renamed


def rate_warnings(plan, rates):
    """The two document-level rewrites the rate makes (core/plan.ts `deserializeDocument` and
    `setPlanSampleRate`): a `sampleRate` the unit does not run at is read as models.json
    `rates.defaultRate`, and a Track Count on the recorder (`rates.recorder`) above the ceiling at
    the rate the document loads at is lowered to it."""
    if not isinstance(rates, dict):
        return []
    out = []
    written = plan.get("sampleRate")
    known = is_number(written) and written in rates["rates"]
    rate = written if known else rates["defaultRate"]
    if "sampleRate" in plan and not known:
        out.append(
            f"sampleRate: the app loads this plan at {rates['defaultRate']} — {written!r} is not one of the "
            f"rates the unit runs at ({', '.join(str(r) for r in rates['rates'])})"
        )
    node_params = plan.get("nodeParams")
    recorder = rates["recorder"]
    sdrec = node_params.get(recorder) if isinstance(node_params, dict) else None
    count = sdrec.get("sdRecTrackCount") if isinstance(sdrec, dict) else None
    ceiling = rates["trackCountCeiling"].get(str(int(rate)))
    if is_number(count) and is_number(ceiling) and count > ceiling:
        out.append(
            f"node param {recorder}.sdRecTrackCount: the app lowers this to {ceiling} on load — the "
            f"recorder holds no more tracks at {int(rate)} Hz"
        )
    return out


def fx_catalogue_warnings(node_id, fx, channel, out, bounded):
    """The two FX repairs that need the channel's own catalogue: a `type` its menu does not
    offer, which the app DROPS (a menu has no nearest member to move to), and a finite number
    outside what its control admits, which the app BOUNDS.

    Both come from `fxChannels` in models.json, generated from the app's catalogue — the two
    questions this tool could not answer before it carried them.

    They go to DIFFERENT lists because the app does different things with them, and the
    sentence each is printed under says which: a dropped value is gone and the effect runs on
    its own default, while a bounded one is still sent — as the bound. Printed under one
    heading, every bound announced itself as a deletion."""
    if not isinstance(channel, dict) or not isinstance(fx, dict):
        return
    types = channel.get("types")
    if isinstance(types, list) and "type" in fx and is_number(fx["type"]) and fx["type"] not in types:
        out.append((f"{node_id}.fxEffect.type", f"{fx['type']!r} is not a type this channel offers"))
    params = fx.get("params")
    specs = channel.get("params")
    if not isinstance(params, dict) or not isinstance(specs, dict):
        return
    for key, raw in params.items():
        spec = specs.get(key)
        if not isinstance(spec, dict) or not is_number(raw):
            continue
        admitted = fx_admitted(spec, raw)
        if admitted != raw:
            bounded.append((f"{node_id}.fxEffect.params.{key}", f"{raw!r} is bounded to {admitted!r}"))


# The keys `fx_effect_warnings` answers for itself; every other one goes to the general walk.
FX_EFFECT_KEYS = ("on", "level", "type", "params")


def fx_effect_warnings(node_id, fx, out):
    """Collect everything the app removes from one node's fxEffect (path, why).

    Returns True when the WHOLE section goes, so the caller asks the channel's catalogue
    nothing about values the load has already deleted.

    Two stages remove a value and this owns both, because at this path they mean the
    same thing to the author. The document sanitiser drops a leaf that is neither a
    boolean nor a finite number; the load-time repair then drops what SURVIVED that and
    still is not a value the write path can send — a boolean or an object under a key
    that holds a number, an effect object or a parameter map that is not an object. The
    effect then runs on its own factory default and the app says so on the status line.

    The other two repairs — a `type` the channel's menu does not offer, and a finite number
    outside what its control admits — need the channel's own catalogue and are reported by
    `fx_catalogue_warnings`, from the `fxChannels` entry models.json carries."""
    if not isinstance(fx, dict):
        out.append((f"{node_id}.fxEffect", f"{fx!r} is not an object, which drops the whole effect"))
        return True
    # An empty group sanitizes to nothing and the app removes the key, so the loaded plan
    # differs from the document as written. The load then fills the channel's factory
    # effect, which a write sends and the write confirm names as values nobody chose.
    if not fx:
        out.append(
            (
                f"{node_id}.fxEffect",
                "an empty effect object carries nothing and the app removes the key, "
                "which lands where omitting the section lands — the channel's factory effect, "
                "supplied by the loader and sent by the write",
            )
        )
        return True
    # Nothing in it survives, so the KEY goes and the effect runs on the channel's factory
    # values — the same removal the empty object above is a special case of. Reported at the
    # section, because naming a leaf inside a section the app deleted sends a plan author to
    # repair a path that no longer exists.
    if not survives_sanitizer(fx):
        out.append((f"{node_id}.fxEffect", GROUP_REMOVED))
        return True
    # Array slots 1 and 2 are not fields of this section: no control of the unit's own reaches
    # either, so the app neither reads them nor writes them. A document naming one loses the key
    # at the load, whatever its value, so the removal is reported here rather than the value
    # being checked — a warning about the value would say the value is wrong, and it is the KEY
    # that is.
    for key, slot in (("on", 1), ("level", 2)):
        if key in fx:
            out.append(
                (
                    f"{node_id}.fxEffect.{key}",
                    f"array slot {slot} is not a parameter this app carries — no control of the "
                    "unit's own reaches it, so the app neither reads it nor writes it and the load "
                    "removes the key. The unit keeps whatever it holds at that address",
                )
            )
    if "type" in fx and not is_number(fx["type"]):
        out.append((f"{node_id}.fxEffect.type", f"{fx['type']!r} is not a finite number"))
    # Every key this function does not recognise is an ordinary node-param value: the app
    # keeps a well-formed one and removes the rest, exactly as it does anywhere else. Asked
    # by NAME for four of them, a sibling key holding a container, a string or a bad array was
    # removed at the load with nothing reporting it — which is the same class the group rule
    # was written for, one section further in.
    for k, v in fx.items():
        if k in FX_EFFECT_KEYS:
            continue
        dropped_child(k, v, f"{node_id}.fxEffect", out)
    params = fx.get("params")
    if params is None and "params" not in fx:
        return False
    if not isinstance(params, dict):
        out.append((f"{node_id}.fxEffect.params", f"{params!r} is not an object, which drops every parameter"))
        return False
    # An empty map is removed the way any emptied group is. Reported because the tool's whole
    # claim is that a document it passes loads unchanged, and this one does not — the key goes.
    if not params:
        out.append(
            (
                f"{node_id}.fxEffect.params",
                "an empty parameter map carries nothing and the app removes the key",
            )
        )
        return False
    # …and a map whose keys all go is removed just as whole, so it is named at the MAP. Asked
    # per key instead, a document whose only parameter is a container was answered with that
    # parameter's path while the app had deleted the map around it.
    if not survives_sanitizer(params):
        out.append((f"{node_id}.fxEffect.params", GROUP_REMOVED))
        return False
    for k, v in params.items():
        if k == "__proto__":
            out.append((f"{node_id}.fxEffect.params.{k}", PROTO_REMOVED))
            continue
        # NOT recursed into: a parameter is one number, so an object here is a malformed
        # parameter rather than a group whose leaves could be read one at a time.
        if not is_number(v):
            out.append((f"{node_id}.fxEffect.params.{k}", f"{v!r} is not a finite number"))


# The two node-param paths that hold a SCALAR and nothing else: the insert-FX bypass, and
# every engine slot under it. The general walk below recurses into a container because the
# nested groups are containers (`gate` is a record, `eqBands` an array), so it would read a
# finite leaf INSIDE one as a value the app keeps. The app does not: the load-time repair
# removes a container from either of these outright, and an author who is not told watches
# the setting disappear after this tool said the document was clean.
def insert_fx_family(selector, param_space):
    """The namespace a selector's engine values live under, or None when it has none.

    The app answers this with a `switch` over the selector VALUE, so only a value the
    catalogue names exactly has a family: no selector written, No Effect, an unknown number,
    and a NON-INTEGER all answer None. Truncating to an int instead put `1793.5` in the
    compander's namespace, where the app puts it nowhere and deletes the map."""
    if selector is None or not is_number(selector) or float(selector) != int(selector):
        return None
    space = (param_space or {}).get(str(int(selector)))
    return (space or {}).get("family")


# A BARE slot is what the app's own test accepts, which is ASCII digits and nothing else.
# Python's `str.isdigit()` is true of other scripts' digits as well, so a full-width `６` was
# read as a slot number the app keeps as an ordinary key.
BARE_SLOT = re.compile(r"^[0-9]+$")


def js_key_order(keys):
    """The order JavaScript walks an object's own keys: canonical array indices first, in
    ascending numeric order, then everything else in insertion order.

    It decides which of two bare aliases reaches the family's key first and which is dropped
    for colliding with it — `{"06": 9, "6": 5}` is walked `6` then `06` however it was
    written, so the value that survives is 5."""

    def is_index(k):
        return BARE_SLOT.match(k) is not None and str(int(k)) == k and int(k) < 2**32 - 1

    indices = sorted((k for k in keys if is_index(k)), key=int)
    return indices + [k for k in keys if not is_index(k)]


# What the app does with one key the document wrote. Everything but `keep` and `rekey` means
# the key is gone; they are told apart because each is a different sentence to the author.
KEEP, REKEY, DROP_PROTO, DROP_SCALAR, DROP_UNQUALIFIED, DROP_COLLISION = (
    "keep",
    "rekey",
    "proto",
    "scalar",
    "unqualified",
    "collision",
)


def insert_fx_dispositions(slots, family):
    """What becomes of each key the document wrote, by SOURCE key.

    A set of surviving keys cannot answer this: two keys can normalise onto one destination,
    and then the set says the destination is there while one of the two values is gone. The
    app keeps the qualified key and drops the bare one that collides with it, so the author's
    value silently becomes the other one's.

    Mirrors `qualifyInsertFxParams`: every non-bare key is copied first, then each bare key is
    re-keyed onto the family unless that destination is already taken."""
    if not isinstance(slots, dict):
        return {}
    out = {}
    for k, v in slots.items():
        if k == "__proto__":
            out[k] = DROP_PROTO
        elif not (isinstance(v, bool) or is_number(v)):
            out[k] = DROP_SCALAR
        elif not BARE_SLOT.match(k):
            out[k] = KEEP
    taken = {k for k, d in out.items() if d == KEEP}
    for k in js_key_order(list(slots)):
        if k in out:
            continue
        if not family:
            out[k] = DROP_UNQUALIFIED
            continue
        # `Number("06")` is 6, so a leading zero names the same slot as its plain spelling.
        dest = f"{family}:{int(k)}"
        if dest in taken:
            out[k] = DROP_COLLISION
        else:
            taken.add(dest)
            out[k] = REKEY
    return out


def scalar_only_drops(node_id, params, out, param_space=None):
    """Report the scalar-only paths the load-time repair removes."""
    on = params.get("insertFxOn")
    if "insertFxOn" in params and not (isinstance(on, bool) or is_number(on)):
        out.append((f"{node_id}.insertFxOn", f"{on!r} is not a boolean or a finite number"))
    if "insertFxParams" not in params:
        return
    slots = params.get("insertFxParams")
    # The map itself first: an engine map that is not a map is dropped whole, and reporting
    # only its slots would say nothing at all about a document that made it a string — which
    # is what holding the whole field out of the general walk had cost.
    if not isinstance(slots, dict):
        out.append((f"{node_id}.insertFxParams", f"{slots!r} is not an object of engine slots"))
        return
    # Empty, it is removed the way any emptied group is. Held out of the general walk for the
    # container it keeps, this field needs the clause said there as well — its own rule reports
    # per slot, and a map with no slots has nothing for that to report.
    if not slots:
        out.append(
            (
                f"{node_id}.insertFxParams",
                "an empty engine map carries nothing and the app removes the key",
            )
        )
        return
    # What is LEFT once the app has finished, which is what decides whether the map goes or
    # only some of its slots. The generic survival rule answers a different question and got
    # this wrong in both directions: an empty array survives it and is not a scalar, and a bare
    # slot survives it and belongs to no family unless the selector names one.
    family = insert_fx_family(params.get("insertFx"), param_space)
    how = insert_fx_dispositions(slots, family)
    # Nothing is left, so the map itself goes rather than each key in it.
    if not any(d in (KEEP, REKEY) for d in how.values()):
        out.append((f"{node_id}.insertFxParams", GROUP_REMOVED))
        return
    for slot, raw in slots.items():
        path = f"{node_id}.insertFxParams.{slot}"
        what = how.get(slot)
        if what == DROP_PROTO:
            out.append((path, PROTO_REMOVED))
        elif what == DROP_SCALAR:
            out.append((path, f"{raw!r} is not a boolean or a finite number"))
        elif what == DROP_UNQUALIFIED:
            out.append(
                (
                    path,
                    "a bare slot number belongs to the family this node's selector names, and this "
                    "plan names none — so the app drops it rather than re-keying it",
                )
            )
        elif what == DROP_COLLISION:
            out.append(
                (
                    path,
                    f"this slot re-keys onto {family}:{int(slot)}, which the plan already carries — the "
                    "key that names its own family wins, so THIS value is the one the app drops",
                )
            )


def survives_sanitizer(value):
    """Whether the app's document sanitiser leaves anything of `value` behind.

    A leaf survives when it is a boolean or a finite number. An ARRAY survives when every
    element is an object, one bad element dropping the whole array — so an empty array and an
    array of empty objects both survive, vacuously. A GROUP survives only while at least one
    of its own leaves does, which is the clause a walk over leaves alone cannot reach: the app
    removes a group that sanitises to nothing rather than keeping an empty husk, so the key is
    gone and the node falls back to the device default. `__proto__` is not a key the app keeps,
    so it cannot be what holds a group up.
    """
    if isinstance(value, bool) or is_number(value):
        return True
    if isinstance(value, list):
        return all(isinstance(el, dict) for el in value)
    if isinstance(value, dict):
        return any(survives_sanitizer(v) for k, v in value.items() if k != "__proto__")
    return False


GROUP_REMOVED = (
    "this group sanitises to nothing and the app removes the key, so the node "
    "falls back to the device default rather than holding an empty group"
)

PROTO_REMOVED = "the app never keeps a `__proto__` key, so this one is removed whatever it holds"


def dropped_child(key, value, path, out):
    """One child of a container, decided once for every walk site.

    Two of the app's rules live here rather than in the leaf walk, because neither is a
    statement about a leaf. A `__proto__` key is removed whatever it holds, at every level.
    A group nothing survives is removed WHOLE, so the removal is reported at the group rather
    than at its leaves — the same distinction `fxEffect.level` draws: a leaf warning says the
    value is wrong, and here it is the KEY that is gone. Descending anyway would name paths
    that no longer exist to be repaired.

    Written once and called from each site, because spelling it per site is what left the
    `fxEffect` section answering for four key names and nothing else."""
    if key == "__proto__":
        out.append((f"{path}.{key}", PROTO_REMOVED))
        return
    if isinstance(value, dict) and not survives_sanitizer(value):
        out.append((f"{path}.{key}", GROUP_REMOVED))
        return
    dropped_values(value, f"{path}.{key}", out)


def dropped_values(value, path, out):
    """Collect the node-param values the app's loader drops (path, why). Every leaf
    it keeps is a boolean or a finite number, and one malformed element drops the
    whole array — a dropped value silently falls back to the device default.

    The `fxEffect` subtree is NOT walked here: a boolean and a non-empty object survive
    this stage and are removed by the load-time repair instead, so one owner reports
    both (fx_effect_warnings). `insertFxOn` and the engine slots are left out for the same
    reason and reported by `scalar_only_drops`."""
    if isinstance(value, dict):
        for k, v in value.items():
            dropped_child(k, v, path, out)
    elif isinstance(value, list):
        if all(isinstance(el, dict) for el in value):
            for i, el in enumerate(value):
                dropped_values(el, f"{path}[{i}]", out)
        else:
            out.append((path, "an array element is not an object, which drops the whole array"))
    elif not isinstance(value, bool) and not is_number(value):
        out.append((path, f"{value!r} is neither a boolean nor a finite number"))


def read_as_on(value):
    """Whether the app reads a node param as ON: JavaScript truthiness over what the document
    sanitiser keeps. An array the sanitiser keeps is truthy there however empty it is."""
    return survives_sanitizer(value) and (isinstance(value, list) or bool(value))


MISSING = object()


def sanitize(value):
    """What the app's document sanitiser keeps of a node-param value, or MISSING: a boolean or a
    finite number; an array whose every element is an object, each sanitised; a group that keeps
    at least one entry. `__proto__` is never kept."""
    if isinstance(value, bool) or is_number(value):
        return value
    if isinstance(value, list):
        items = [sanitize_record(el) if isinstance(el, dict) else MISSING for el in value]
        return MISSING if any(el is MISSING for el in items) else items
    if isinstance(value, dict):
        rec = sanitize_record(value)
        return rec if rec else MISSING
    return MISSING


def sanitize_record(value):
    out = {}
    for k, v in value.items():
        if k == "__proto__":
            continue
        kept = sanitize(v)
        if kept is not MISSING:
            out[k] = kept
    return out


# The node-param keys whose shape the FX checks own rather than the factory comparison.
KIND_WALK_SKIPS = ("fxEffect",)

KIND_WORDS = {"number": "a number", "boolean": "an on/off", "dict": "a group of values", "list": "a list"}


def kind_of(value):
    if isinstance(value, bool):
        return "boolean"
    if is_number(value):
        return "number"
    if isinstance(value, list):
        return "list"
    return "dict"


def kind_drops(carried, factory, path=()):
    """The paths whose value is not the factory value's kind there (core/plan-validate.ts
    `kindMismatches`): a value that is not a number where the factory holds a number, a group
    or a list where it holds an on/off, anything but a group where it holds one and anything but
    a list where it holds one. A number where the factory holds an on/off is the conversion's,
    not this. `carried` is SANITISED; a path the factory does not carry is left alone. Returns
    (steps, value, expected kind)."""
    if carried is MISSING or carried is None:
        return []
    fk = kind_of(factory)
    if fk == "number":
        return [] if is_number(carried) else [(path, carried, fk)]
    if fk == "boolean":
        return [(path, carried, fk)] if isinstance(carried, (dict, list)) else []
    if fk == "list":
        if not isinstance(carried, list):
            return [(path, carried, fk)]
        out = []
        for i, f in enumerate(factory):
            out.extend(kind_drops(carried[i] if i < len(carried) else MISSING, f, path + (i,)))
        return out
    if not isinstance(carried, dict):
        return [(path, carried, fk)]
    out = []
    for key, f in factory.items():
        if not path and key in KIND_WALK_SKIPS:
            continue
        out.extend(kind_drops(carried.get(key, MISSING), f, path + (key,)))
    return out


def step_path(node_id, steps):
    """`node.eqBands[0].on` from the keys and indices that reach it."""
    out = node_id
    for step in steps:
        out += f"[{step}]" if isinstance(step, int) else f".{step}"
    return out


def with_paths(params, paths, stand_in=MISSING):
    """`params` with the values at `paths` removed, or replaced by `stand_in`. Removed, the node
    reads as the load leaves it. Replaced by a leaf the sanitiser keeps, the sanitiser's own walk
    does not report the group around it as emptied: the kind check runs after the sanitiser, so
    a group it empties is still there."""
    if not paths:
        return params
    view = copy.deepcopy(params)
    for steps in paths:
        holder = view
        for step in steps[:-1]:
            holder = holder[step]
        if stand_in is not MISSING:
            holder[steps[-1]] = stand_in
        elif isinstance(holder, dict):
            holder.pop(steps[-1], None)
    return view


def js_round(value):
    """JavaScript's `Math.round`: the nearest integer, a tie going to +infinity."""
    floor = math.floor(value)
    return floor if value - floor < 0.5 else floor + 1


def admit(rule, value):
    """The value a leaf rule admits (core/control/translate.ts `admitLeaf`), which is the value
    the write sends: a value off a menu is the menu's default; a window rounds first where it is
    an integer one, then holds the value to the window, then moves it to the nearest point of a
    grid or stop table. Grid and stop distances use exact decimal values, with a tie going
    to the lower value."""
    if "menu" in rule:
        if value in rule["menu"]:
            return value
        for key, target in (rule.get("map") or {}).items():
            if float(key) == value:
                return target
        return rule["def"]
    v = js_round(value) if rule.get("integer") else value
    v = rule["min"] if v < rule["min"] else rule["max"] if v > rule["max"] else v
    grid = rule.get("grid")
    if grid is not None:
        step = Fraction(str(grid))
        units = Fraction(str(v)) / step
        floor = units.numerator // units.denominator
        rounded = floor + (units - floor > Fraction(1, 2))
        return float(rounded * step)
    steps = rule.get("steps")
    if steps:
        twice = 2 * Fraction(str(v))
        low, high = 0, len(steps) - 1
        while low < high:
            middle = (low + high) // 2
            boundary = Fraction(str(steps[middle])) + Fraction(str(steps[middle + 1]))
            if twice <= boundary:
                high = middle
            else:
                low = middle + 1
        v = steps[low]
    return v


def value_at(params, steps):
    holder = params
    for step in steps:
        if isinstance(step, int):
            holder = holder[step] if isinstance(holder, list) and step < len(holder) else None
        else:
            holder = holder.get(step) if isinstance(holder, dict) else None
        if holder is None:
            return None
    return holder


INSERT_FX_KEY = re.compile(r"^(.+):([0-9]+)$")


def family_slots(param_space):
    """Each insert-FX family's writable slots, by slot number."""
    out = {}
    for space in (param_space or {}).values():
        if isinstance(space, dict) and isinstance(space.get("family"), str):
            out[space["family"]] = {s["slot"]: s for s in space.get("slots") or [] if isinstance(s, dict)}
    return out


def leaf_rule_bounds(node_id, params, rules, param_space, takes_insert, contexts, dropped, bounded):
    """The values the load moves to the value the write sends (core/plan-validate.ts
    `paramRangeProblems`, by `nodeLeafRules`): each leaf models.json `leafRules` lists for the
    node, and each insert-FX engine key under the rule of the family it names — a bare slot
    under the family the selector names, the key it is re-keyed to on load. A leaf the write
    never sends (`unsent`) is removed instead. A rule carrying a variant for a state the node is
    in (`contexts`) is read under that variant."""
    for path, rule in (rules or {}).items():
        for context in contexts:
            rule = rule.get(context, rule)
        value = value_at(params, leaf_steps(path))
        if not is_number(value):
            continue
        if rule.get("unsent"):
            dropped.append((f"{node_id}.{path}", "the write never sends this key here, so the load removes it"))
            continue
        admitted = admit(rule, value)
        if admitted != value:
            bounded.append((f"{node_id}.{path}", f"{value!r} is bounded to {admitted!r}"))
    slots = params.get("insertFxParams")
    if not takes_insert or not isinstance(slots, dict):
        return
    family = insert_fx_family(params.get("insertFx"), param_space)
    how = insert_fx_dispositions(slots, family)
    by_family = family_slots(param_space)
    for key, value in slots.items():
        if not is_number(value):
            continue
        if how.get(key) == REKEY:
            key = f"{family}:{int(key)}"
        elif how.get(key) != KEEP:
            continue
        m = INSERT_FX_KEY.match(key)
        spec = by_family.get(m.group(1), {}).get(int(m.group(2))) if m else None
        if spec is None:
            continue
        admitted = admit({"min": spec["rawMin"], "max": spec["rawMax"], "integer": True}, value)
        if admitted != value:
            bounded.append((f"{node_id}.insertFxParams.{key}", f"{value!r} is bounded to {admitted!r}"))


def comp_eq_type(node_id, params, leaf_rules, factory):
    """A MONO IN's comp/EQ order as the write sends it: its own value admitted by its rule, or the
    factory one the load fills in for an absent value."""
    rule = ((leaf_rules or {}).get(node_id) or {}).get("compEqType")
    value = params.get("compEqType")
    if rule is None:
        return None
    if not is_number(value):
        value = ((factory or {}).get(node_id) or {}).get("compEqType")
    return admit(rule, value) if is_number(value) else None


def hi_z_on(node_id, params, hi_z, side):
    """Whether HI-Z is on for one jack of a MIC/LINE node: that jack carries the switch and the
    node's params hold it on."""
    return (
        bool(hi_z)
        and side in (hi_z.get("jacks") or {}).get(node_id, [])
        and read_as_on(params.get(f"hiZ{side}"))
    )


def geq_contexts(node_id, params, geq, rules):
    """The contexts a Flex12GEQ bus's band rules are read under: `geqLimitL<n>` / `geqLimitR<n>`,
    each side's GEQ Limit as the load admits it, where it is not the factory ±15 dB (0). `geq` is
    the `geq` entry models.json carries."""
    if not geq or node_id not in (geq.get("buses") or []):
        return []
    out = []
    for s, side in ((0, "L"), (1, "R")):
        rule = (rules or {}).get(f"geq.sides[{s}].limit")
        if rule is None:
            continue
        value = value_at(params, ["geq", "sides", s, "limit"])
        limit = admit(rule, value) if is_number(value) else rule["def"]
        if limit != 0:
            out.append(f"geqLimit{side}{int(limit)}")
    return out


def geq_active_bounds(node_id, params, geq, rules, contexts, bounded):
    """A Flex12GEQ side with more than `maxActive` bands away from 0 dB, which the unit's own
    screen never leaves (core/plan-validate.ts `geqActiveBounds`): the bands nearest 0 dB go to
    0 dB until that many are left — between two equally far, the higher band first. Read after
    the leaf bounds, so a band they moved counts where it lands and is reported once, at 0."""
    if not geq or node_id not in (geq.get("buses") or []):
        return
    cap = geq.get("maxActive", 12)
    for s in (0, 1):
        away = []
        x = 0
        while f"geq.sides[{s}].bands[{x}].gain" in (rules or {}):
            path = f"geq.sides[{s}].bands[{x}].gain"
            rule = rules[path]
            for context in contexts:
                rule = rule.get(context, rule)
            value = value_at(params, leaf_steps(path))
            landed = admit(rule, value) if is_number(value) else 0
            if landed != 0:
                away.append((landed, x, value))
            x += 1
        if len(away) <= cap:
            continue
        away.sort(key=lambda a: (abs(a[0]), -a[1]))
        for _landed, band, value in away[: len(away) - cap]:
            path = f"{node_id}.geq.sides[{s}].bands[{band}].gain"
            bounded[:] = [b for b in bounded if b[0] != path]
            bounded.append(
                (path, f"{value!r} is past the {cap} bands a side may hold away from 0 dB, so it is bounded to 0")
            )


def hi_z_bounds(node_id, params, hi_z, bounded):
    """A jack carrying HI-Z with HI-Z on: the load turns that jack's +48V off (HI-Z kept), the
    repair `paramRangeProblems` makes beside A.Gain's ceiling there, which is the `hiZL` /
    `hiZR` variant of the gain's rule. `hi_z` is the `hiZ` entry models.json carries."""
    for side in ("L", "R"):
        key = f"phantom{side}"
        if hi_z_on(node_id, params, hi_z, side) and key in params and read_as_on(params[key]):
            bounded.append(
                (f"{node_id}.{key}", f"{params[key]!r} is bounded to False — +48V and HI-Z are never on together")
            )


LEGACY_CHANNEL_INPUT_KEYS = ("gain", "phantom", "clipSafe", "hiZ")
JACK_KEYS = tuple(f"{field}{side}" for field in LEGACY_CHANNEL_INPUT_KEYS for side in ("L", "R"))
MONO_CHANNEL_RE = re.compile(r"^ch(\d+)$")
# D.Gain id 12 is shared by the USB DAW sources, one instance each, so it names no one source.
SHARED_D_GAIN_ID = 12


def migrate_input_stage(node_params, model):
    """The load's move of a document's channel-held input stage (core/plan.ts
    `migrateInputStage`): a mono channel CH n's key goes to jack n of the MIC/LINE node holding
    it, a stereo channel's gain to the D.Gain of the source its model's legacy map names, and a
    key the document also writes at the destination wins over the channel's copy. Every
    input-stage key that addresses nothing on this model — a stereo channel's +48V / Clip Safe /
    HI-Z, HI-Z on a channel or jack without it, a jack key off a MIC/LINE node, a D.Gain on a
    node with none — is dropped. Only what the sanitiser keeps is moved; what it drops is named
    at the path the document wrote it. Returns the node params as the move leaves them and one
    warning per key."""
    stage = model.get("inputStage") or {}
    jack_base = stage.get("jackBase") or {}
    d_gain = stage.get("dGainSources") or {}
    legacy_stereo = stage.get("legacyStereoDGain") or {}
    legacy_hi_z = stage.get("legacyHiZChannels") or []
    hi_z_jacks = (model.get("hiZ") or {}).get("jacks") or {}
    source_of_id = {i: n for n, i in d_gain.items() if i != SHARED_D_GAIN_ID}
    out = {k: (dict(v) if isinstance(v, dict) else v) for k, v in node_params.items()}
    warnings = []

    def drop(node_id, key, why):
        del out[node_id][key]
        warnings.append(f"node param {node_id}.{key}: the app drops this value on load — {why}")

    def move(node_id, key, to, to_key):
        value = out[node_id].pop(key)
        dest = out.get(to)
        if dest is not None and not isinstance(dest, dict):
            warnings.append(f"node {to}: the app drops this node's params on load — nodeParams entries must be objects")
            dest = None
        if dest is None:
            dest = out[to] = {}
        if to_key in dest and sanitize(dest[to_key]) is not MISSING:
            warnings.append(
                f"node param {node_id}.{key}: the app drops this value on load — the document also writes "
                f"{to}.{to_key}, which is the one kept"
            )
            return
        dest[to_key] = value
        warnings.append(
            f"node param {node_id}.{key}: the app moves this value to {to}.{to_key} on load — the unit keeps "
            "it there, on the jack or the source the channel's index addressed"
        )

    for node_id in list(out):
        params = out[node_id]
        if node_id == "__proto__" or not isinstance(params, dict):
            continue
        mono = MONO_CHANNEL_RE.match(node_id)
        stereo = STEREO_CHANNEL_RE.match(node_id)
        for key in LEGACY_CHANNEL_INPUT_KEYS:
            if key not in params:
                continue
            kept = sanitize(params[key])
            if kept is MISSING:
                continue
            gone = []
            dropped_values(params[key], f"{node_id}.{key}", gone)
            warnings.extend(f"node param {path}: the app drops this value on load — {why}" for path, why in gone)
            params[key] = kept
            if mono:
                jack = int(mono.group(1)) - 1
                holder = next((n for n, base in jack_base.items() if jack in (base, base + 1)), None)
                if holder is None:
                    drop(node_id, key, "this model has no MIC/LINE jack at this channel's index")
                elif key == "hiZ" and node_id not in legacy_hi_z:
                    drop(node_id, key, "this channel's jack carries no HI-Z")
                else:
                    move(node_id, key, holder, f"{key}{'R' if jack - jack_base[holder] else 'L'}")
            elif stereo and key == "gain":
                source = source_of_id.get(legacy_stereo.get(node_id))
                if source is None:
                    drop(node_id, key, "this model has no D.Gain source at this channel's address")
                else:
                    move(node_id, key, source, "dGain")
            else:
                drop(node_id, key, "this node holds no input stage")
    for node_id in list(out):
        params = out[node_id]
        if node_id == "__proto__" or not isinstance(params, dict):
            continue
        base = jack_base.get(node_id)
        for key in list(params):
            if sanitize(params[key]) is MISSING:
                continue
            if key in JACK_KEYS:
                side = key[-1]
                if base is None:
                    drop(node_id, key, "this node is not a MIC/LINE input")
                elif key.startswith("hiZ") and side not in hi_z_jacks.get(node_id, []):
                    drop(node_id, key, "this jack carries no HI-Z")
            elif key == "dGain" and node_id not in d_gain:
                drop(node_id, key, "this node has no D.Gain")
    return out, warnings


def node_param_warnings(
    plan,
    nodes,
    pairs,
    fx_channels,
    param_space=None,
    hi_z=None,
    factory=None,
    leaf_rules=None,
    version=PLAN_VERSION,
    geq=None,
):
    """Everything the app would quietly change about the plan's node params: values
    it drops on load, Ducker settings on the wrong node, the params that need care
    on real hardware (raw units, effect selectors), and insert-FX slots two nodes
    claim at once.

    A finite FX value outside what its control admits, and a `type` the channel's menu does
    not offer, are covered too — by `fx_catalogue_warnings`, which reads the `fxChannels`
    entry models.json carries. What needs no catalogue at all is a value that is not a number,
    which is fx_effect_warnings. +48V and A.Gain on a HI-Z jack with HI-Z on are hi_z_bounds, and
    a Flex12GEQ side past twelve bands away from 0 dB is geq_active_bounds."""
    out = []
    slot_holders = {}
    node_params = plan.get("nodeParams")
    if node_params is not None and not isinstance(node_params, dict):
        return ["nodeParams is not an object — the app loads the plan with no node params at all"]
    def takes_insert_fx(node_id):
        if node_id in OUTPUT_INSERT_FX_NODES:
            return True
        return nodes.get(node_id, {}).get("kind") == "channel" and not STEREO_CHANNEL_RE.match(node_id)

    for node_id, params in (node_params or {}).items():
        if node_id == "__proto__":
            out.append(f"node param {node_id}: the app drops this value on load — {PROTO_REMOVED}")
            continue
        if not isinstance(params, dict):
            out.append(f"node {node_id}: the app drops this node's params on load — nodeParams entries must be objects")
            continue
        dropped = []
        # A value of the wrong kind for its key goes whole, so it is named at its own path and the
        # walks after it read the node without it.
        kinds = kind_drops(sanitize_record(params), (factory or {}).get(node_id), ())
        for steps, value, expected in kinds:
            dropped.append(
                (step_path(node_id, steps), f"{value!r} is not {KIND_WORDS[expected]}, which this key holds")
            )
        kind_paths = [steps for steps, _value, _expected in kinds]
        # `insertFxOn` and `insertFxParams` are held out of the general walk and reported by
        # their own rule: it keeps a container, theirs does not.
        walked = {
            k: v
            for k, v in with_paths(params, kind_paths, 0).items()
            if k not in ("fxEffect", "insertFxOn", "insertFxParams")
        }
        dropped_values(walked, node_id, dropped)
        params = with_paths(params, kind_paths)
        scalar_only_drops(node_id, params, dropped, param_space)
        bounded = []
        if version < 2 and isinstance(params.get("fxEffect"), dict):
            fx, renamed = legacy_fx_renamed(params["fxEffect"], (fx_channels or {}).get(node_id))
            for old, new in renamed:
                out.append(
                    f"node param {node_id}.fxEffect.params.{old}: the app renames this to {new} on load — "
                    "a version-1 document's name for it"
                )
            params = {**params, "fxEffect": fx}
        if "fxEffect" in params:
            gone = fx_effect_warnings(node_id, params["fxEffect"], dropped)
            if not gone:
                fx_catalogue_warnings(node_id, params["fxEffect"], (fx_channels or {}).get(node_id), dropped, bounded)
        contexts = [
            c
            for c, on in (
                ("hiZL", hi_z_on(node_id, params, hi_z, "L")),
                ("hiZR", hi_z_on(node_id, params, hi_z, "R")),
                ("linked", params.get("stereoLink") is True),
                ("ssmcs", comp_eq_type(node_id, params, leaf_rules, factory) == COMP_EQ_SSMCS),
            )
            if on
        ] + geq_contexts(node_id, params, geq, (leaf_rules or {}).get(node_id))
        leaf_rule_bounds(
            node_id,
            params,
            (leaf_rules or {}).get(node_id),
            param_space,
            takes_insert_fx(node_id),
            contexts,
            dropped,
            bounded,
        )
        hi_z_bounds(node_id, params, hi_z, bounded)
        geq_active_bounds(node_id, params, geq, (leaf_rules or {}).get(node_id), contexts, bounded)
        for path, why in dropped:
            out.append(f"node param {path}: the app drops this value on load — {why}")
        for path, why in bounded:
            out.append(f"node param {path}: the app bounds this value on load — {why}")
        if any(k in params for k in DUCKER_KEYS) and nodes.get(node_id, {}).get("kind") != "ducker":
            duckers = ", ".join(i for i, n in nodes.items() if n.get("kind") == "ducker")
            out.append(
                f"node {node_id}: duckerOn/ducker have no effect here — set them on the channel's own ducker node ({duckers})"
            )
        if "insertFx" in params:
            out.append(f"node {node_id}: {SELECTOR_KEYS['insertFx']} resets that effect's parameters on the device")
        slot = insert_fx_slot(node_id, params, nodes)
        seeded = insert_fx_seeded(params, param_space) if slot else []
        if seeded:
            out.append(
                f"node {node_id}: the app fills insertFxParams {', '.join(seeded)} with the selected "
                "effect's own defaults on load, and the write sends them"
            )
        if slot:
            held = slot_holders.setdefault(slot, [])
            # A STEREO-linked pair holds one insert effect between its two channels — the unit
            # mirrors the selector across them and both point at one engine — so the pair claims
            # the slot once, as the app's own census counts it. Without this the tool reports the
            # document plan-schema.md tells an author to write (the same effect on both members)
            # as a collision the app does not raise.
            pair = pair_of(node_id, pairs)
            partner = None
            if pair is not None and pair_is_linked(node_id, pairs, node_params or {}):
                candidate = pair[1] if pair[0] == node_id else pair[0]
                if insert_fx_wire_state(node_params or {}, candidate, {})[0] == insert_fx_wire_state(node_params or {}, node_id, {})[0]:
                    partner = candidate
            if partner is None or partner not in held:
                held.append(node_id)
        # The section's PRESENCE, not the `type` key: the selector is emitted whether or not
        # the document names a type (an absent one resolves to the channel's factory type),
        # and every parameter slot goes with it. There is no partial FX write, so a plan
        # naming a single parameter resets the effect exactly as one naming a type does. Leaving
        # the whole section out does not keep the unit's effect either — the app completes a
        # document from the model's factory values and sends that — so the only plan that keeps
        # it is one carrying the unit's own values, which is what this line has to say. Paired
        # with the raw-values advice it used to draw, an author was told to omit
        # `fxEffect.params`, which keeps the section, writes the selector, and resets what they
        # meant to preserve.
        if isinstance(params.get("fxEffect"), dict) and params["fxEffect"]:
            named = "type" in params["fxEffect"]
            out.append(
                f"node {node_id}: {SELECTOR_KEYS['fxEffect.type']} resets that effect's parameters on the device"
                + ("" if named else " — the selector is written even though this plan names no type")
                + ". The EFFECT TYPE and every parameter slot go out whenever this section is present, so "
                "omitting fxEffect.params keeps nothing — and neither does omitting the whole section, since "
                "the app fills in the channel's factory effect and writes that"
            )
        for key, note in RAW_PARAM_KEYS.items():
            if key in params:
                out.append(f"node {node_id}: {note} — {RAW_ADVICE}")
    # The same irreversible writes, reached from the other side. A document that says nothing
    # about a selector is completed from the model's factory values, so the selector goes out
    # and what the unit holds is replaced. Silence used to be the way to leave a channel alone;
    # it is not one any more, and an author who is not told reads the absence as safety. Three
    # keys carry that: an FX channel's effect, an insert-FX selector (whose factory value is No
    # Effect, so an omitted one CLEARS the unit's insert effect), and an SSMCS strip — the last
    # only where the document itself puts the channel in that comp/EQ order, since the factory
    # order sends no SSMCS at all.
    written = {i: p for i, p in (node_params or {}).items() if isinstance(p, dict)}

    # Each of these asks whether the document carries a value the app can USE, not whether the
    # key is present: the loader completes what it drops, so a key holding the wrong kind of
    # thing lands in the same place as one that was never written, and an author told the
    # opposite by its presence reads the absence of a warning as safety. `is_number` is the
    # file's own guard for this (insert_fx_slot), and it is what keeps `true` out of the SSMCS
    # comparison below — Python reads `True == 1` as true, while the app's own `===` does not.
    def usable(node_id, key, kind):
        value = written.get(node_id, {}).get(key)
        return bool(value) and isinstance(value, dict) if kind == "map" else is_number(value)

    for ids, note in (
        (
            [i for i in nodes if i.startswith("bus.fx") and not usable(i, "fxEffect", "map")],
            "carry no usable fxEffect, so the app fills in each channel's factory effect and the "
            "write sends it",
        ),
        (
            [i for i in nodes if takes_insert_fx(i) and not usable(i, "insertFx", "number")],
            "carry no usable insertFx, so the app fills in the factory value (No Effect) and the "
            "write clears whatever insert effect the unit is holding",
        ),
        (
            [
                i
                for i in nodes
                if is_number(written.get(i, {}).get("compEqType"))
                and written.get(i, {}).get("compEqType") == COMP_EQ_SSMCS
                and not usable(i, "ssmcs", "map")
            ],
            "select the SSMCS comp/EQ order and carry no usable ssmcs, so the app fills in the "
            "factory strip and the write sends it over whatever the unit has dialled in",
        ),
    ):
        if ids:
            out.append(
                f"{', '.join(ids)}: {note} — whatever the unit holds there is replaced. To keep the "
                "unit's values, carry them in the plan (fetch the plan back from the unit)"
            )
    for slot, ids in slot_holders.items():
        if len(ids) > 1:
            out.append(
                f"insert FX: {', '.join(ids)} select into the one device-wide {slot} slot — "
                "the unit runs only one at a time, so the app warns on load; give the effect to a single node"
            )
    return out


def format_report(plan, problems):
    lines = [
        "URX Router plan validation failed",
        f"model: {plan.get('modelId') if isinstance(plan, dict) else None}",
        f"problems: {len(problems)}",
        "",
    ]
    # Routing problems name both endpoints; a document-level one (the format tag,
    # the version, the model) has no wire to point at, so it prints on its own.
    lines += [f"[{reason}] {frm} -> {to}" if to else f"[{reason}] {frm}" for reason, frm, to in problems]
    return "\n".join(lines)


class NotJson(ValueError):
    """Text the app's JSON.parse refuses."""


def refuse_constant(name):
    raise NotJson(f"{name} is not a JSON value")


def parse_document(text):
    """The plan in `text`, read by the grammar the app's JSON.parse reads: NaN, Infinity and
    -Infinity raise NotJson like any other text that is not JSON."""
    try:
        return json.loads(text, parse_constant=refuse_constant)
    except json.JSONDecodeError as err:
        raise NotJson(str(err)) from err


def encode_plan_param(text):
    """The `?plan=` value for a document's own text, carried as written, so every number keeps
    the spelling the document gave it."""
    raw = text.encode("utf-8")
    co = zlib.compressobj(9, zlib.DEFLATED, -15)  # raw deflate = CompressionStream "deflate-raw"
    deflated = co.compress(raw) + co.flush()
    return "z" + base64.urlsafe_b64encode(deflated).rstrip(b"=").decode("ascii")


def main(argv=None):
    # Written as UTF-8 whatever the locale. A pipe otherwise takes the locale's encoding —
    # cp932 on a Japanese Windows — where a report naming a character it lacks raises
    # UnicodeEncodeError and a warning's dashes come out as —.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="Validate / encode a URX Router plan.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    pv = sub.add_parser("validate", help="check a plan against the routing rules")
    pv.add_argument("plan")
    pu = sub.add_parser("url", help="validate, then emit a ?plan= deep link")
    pu.add_argument("plan")
    pu.add_argument("--base", default=DEFAULT_BASE, help="demo base URL")
    args = ap.parse_args(argv)

    # utf-8-sig drops one leading byte-order mark, as the app's loader does.
    with open(args.plan, encoding="utf-8-sig") as fh:
        text = fh.read()
    try:
        plan = parse_document(text)
    except NotJson as err:
        print(format_report(None, [("notPlanFile", f"not JSON: {err}", "")]))
        return 1
    models = load_models()
    problems, warnings = validate(plan, models)

    for w in warnings:
        print(f"WARNING: {w}", file=sys.stderr)

    if problems:
        print(format_report(plan, problems))
        return 1

    if args.cmd == "validate":
        print("OK" + (f" ({len(warnings)} warning(s))" if warnings else ""))
        return 0

    base = args.base if args.base.endswith("/") else args.base + "/"
    print(f"{base}?plan={encode_plan_param(text)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

// Pins the skill's plan validator against the app it describes.
//
// `.claude/skills/urx-routing-planner/scripts/plan_tool.py` is what an agent runs before it
// hands a generated plan to anyone, and its whole value is one sentence: a document it reports
// clean is one the app loads unchanged. Nothing held that sentence — the skill's hand-written
// half has no other test — so the tool answered OK for documents the loader silently rewrote.
//
// It is asked DIFFERENTIALLY rather than against a table of expected strings: each document is
// run through the tool and through the app's own load (deserialize, then the load-time repair),
// and the two answers have to agree about whether this document survives as written. A table of
// strings would go on passing after the loader changed, which is the failure being pinned.
//
// What the tool cannot answer is declared, not tolerated: the table below carries a row per
// document and the ones the app repairs while the tool passes over them are counted, so the gap
// is a number here rather than a sentence in a docstring. It is currently NONE — the two that
// needed the FX channel's own menu and admitted sets are answered now that models.json carries
// them — and a row that stops warning tomorrow lands in that count rather than passing as one
// more green case.

import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePlanParam, deserialize, deserializeDocument, PLAN_VERSION } from "../src/core/plan";
import { insertFxLayoutProblems, insertFxPairProblems, paramRangeProblems } from "../src/core/plan-validate";
import { getModel, MODEL_IDS } from "../src/models";
import {
  BUS_TYPE_FIXED,
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
  PAN_BAL_PAN,
} from "../src/core/control/params";
import { insertFxWritableSlots } from "../src/core/control/insert-fx-effect";
import { fxParams } from "../src/core/control/fx-effect";
import { atLeast, newestPython } from "./python.test-util.mjs";
import { planToolSession } from "./plan-tool.test-util.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOL = join(ROOT, ".claude/skills/urx-routing-planner/scripts/plan_tool.py");
const NODE = "bus.fx1";

// 3.7 is where a text stream gained the reconfigure the tool writes its output through.
const found = newestPython();
const python = atLeast(found, 3, 7) ? found.exe : null;

// The tool's command line, answered by one interpreter for the whole file (scripts/plan-tool.test-util.mjs).
// The cases about the process itself — its stream encoding, its reading of the file — spawn the
// tool instead, and "the pin's one-process driver" below holds the two answers equal.
const session = python ? planToolSession(python, dirname(TOOL)) : null;
afterAll(() => session?.close());
const runTool = (...argv) => session.run(argv);

const doc = (fx) => ({
  format: "urx-router-plan",
  version: PLAN_VERSION,
  modelId: "URX44V",
  positions: {},
  connections: [],
  nodeParams: { [NODE]: { fxEffect: fx } },
});

/** Every warning line, whatever it is about. The differential above reads only the paths the
 *  app removes; the selector advisory is a statement about what the WRITE does to a document
 *  the app keeps as written, so it has no place in that comparison and its own case reads
 *  the whole output. */
const toolWarnings = (dir, plan) => {
  const file = join(dir, "plan.json");
  writeFileSync(file, JSON.stringify(plan));
  const r = runTool("validate", file);
  expect(r.status, r.stdout).toBe(0);
  return r.stderr;
};

/** The path out of one warning line, or null when the line is not one.
 *
 *  Split at the FIRST colon and a qualified engine key is cut at its own separator:
 *  `ch1.insertFxParams.compander:6` reads as `ch1.insertFxParams.compander`, a path that
 *  exists nowhere, and every comparison against it is then answered by a truncation rather
 *  than by the tool. What ends the path is the reason, and every reason opens the same way. */
const warningPath = (line) => {
  const m = /^WARNING: node param (.+?): the app (?:drops|bounds) this value on load/.exec(line);
  return m ? m[1] : null;
};

/** The same, for the lines that say a value is REMOVED — the question the removal tables ask,
 *  where a value the load moves is a different answer. */
const removalPath = (line) => {
  const m = /^WARNING: node param (.+?): the app drops this value on load/.exec(line);
  return m ? m[1].replace(/\[(\d+)\]/g, ".$1") : null;
};

/** The paths the tool says the app removes. Node-level advice (selector warnings, "verify on
 *  the device") is not an answer to this question and is left out. */
const toolPaths = (dir, plan) => {
  const file = join(dir, "plan.json");
  writeFileSync(file, JSON.stringify(plan));
  const r = runTool("validate", file);
  // Warnings go to stderr and the verdict to stdout; a document that fails outright is a
  // different answer than a clean one, so the exit code is asserted rather than assumed.
  expect(r.status, r.stdout).toBe(0);
  return r.stderr
    .split(/\r?\n/)
    .map(warningPath)
    .filter((p) => p !== null);
};

/** The app's own load, through the functions the loader itself calls: deserialize, then the
 *  load-time repairs (`applyLoadRepairs`) or the repairs and the completion from the model's
 *  factory values that follows them (`prepareLoadedPlan`). The completion is optional here
 *  because the two questions below are different — `appChanges` asks what the document's own
 *  values survive, and the completion answers about the ones it did not write. */
const appLoad = async (plan, fill) => {
  const { deserializeDocument } = await import("../src/core/plan.ts");
  const { planProblems, applyLoadRepairs, prepareLoadedPlan } = await import("../src/core/plan-validate.ts");
  const loaded = deserializeDocument(JSON.stringify(plan)).plan;
  const model = getModel(loaded.modelId);
  (fill ? prepareLoadedPlan : applyLoadRepairs)(model, loaded, planProblems(model, loaded));
  return loaded;
};

/** Whether the app's load leaves this node's fxEffect as the document wrote it. */
const appChanges = async (plan) => {
  const loaded = await appLoad(plan, false);
  return JSON.stringify(loaded.nodeParams[NODE]?.fxEffect) !== JSON.stringify(plan.nodeParams[NODE].fxEffect);
};

/** Every leaf of `value`, by dotted path — the granularity the comparison below needs. */
const leavesOf = (value, path = [], out = new Map()) => {
  if (Array.isArray(value)) value.forEach((v, i) => leavesOf(v, [...path, String(i)], out));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) leavesOf(v, [...path, k], out);
  else if (path.length) out.set(path.join("."), value);
  return out;
};

// Rev-X Hall's own LPF starts well above 0, and no channel offers type 12345. These were the
// two the tool could not answer while models.json carried routing alone; it carries the FX
// channels' menus and admitted sets now, so both are answered and the rows say so. What they
// pin is that the tool's warning and the app's repair agree per document, which is the same
// question every other row asks.
const CASES = [
  ["a document the app writes itself", { type: 0, params: { revxLpf: 40 } }, false, false],
  ["an empty effect object, whose key the app removes", {}, true, true],
  ["a boolean where a number belongs", { type: 0, params: { revxLpf: false } }, true, true],
  // Array slot 2, which the app removes at the load whatever the value is. A finite number in
  // its old window is the shape that reads as valid, so it is the one asked here.
  ["the effect array's slot 2, which the app no longer carries", { type: 0, level: 80 }, true, true],
  // Array slot 1, the same way. A boolean is the shape that reads as valid, so it is the one
  // asked here.
  ["the effect array's slot 1, which the app no longer carries", { type: 0, on: true }, true, true],
  ["a boolean type", { type: false }, true, true],
  ["a boolean parameter map", { type: 0, params: false }, true, true],
  ["an object where a parameter belongs", { type: 0, params: { revxLpf: { x: 1 } } }, true, true],
  ["a string, which the sanitiser drops", { type: 0, params: { revxLpf: "x" } }, true, true],
  ["a null parameter, which the sanitiser drops", { type: 0, params: { revxLpf: null } }, true, true],
  ["an effect object that is not an object", false, true, true],
  ["an effect object that is an array", [{}], true, true],
  ["an empty parameter map, whose key the app removes", { type: 0, params: {} }, true, true],
  ["a number outside its parameter's window", { type: 0, params: { revxLpf: 0 } }, true, true],
  ["a type no channel offers", { type: 12345 }, true, true],
];

// Skipped BY NAME where no CPython 3.7+ runs, rather than passing over a tool it never ran.
// The two carry the format version separately — one in TypeScript, one in Python — and the
// tool REFUSES a document tagged higher than its own. Left behind by a bump, it would report
// `planVersionUnsupported` for every document the app now writes, which is the opposite of a
// missed drop and just as wrong. Read out of the file rather than run, so it holds whether or
// not a CPython is here.
describe("the version the two halves read", () => {
  it("is one number", () => {
    const src = readFileSync(TOOL, "utf8");
    const declared = /^PLAN_VERSION = (\d+)$/m.exec(src);
    expect(declared, "plan_tool.py declares no PLAN_VERSION").not.toBeNull();
    expect(Number(declared[1])).toBe(PLAN_VERSION);
  });
});

// Read as UTF-8 by every caller, and written that way whatever the locale: on a Japanese
// Windows a pipe otherwise takes cp932, where a report naming a character cp932 lacks raises
// instead of printing and a warning's dashes come out escaped. The tool is run under an
// ASCII stream encoding, which no such character survives, so the pins ask the same question
// on a runner whose locale is UTF-8 — where a tool with no reconfiguring would pass them.
describe.skipIf(!python)("plan_tool.py's output", () => {
  const validate = (plan) => {
    const dir = mkdtempSync(join(tmpdir(), "urx-plan-tool-enc-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    return spawnSync(python, [TOOL, "validate", file], {
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "ascii" },
    });
  };

  it("names a character outside the locale's code page rather than raising on it", () => {
    const r = validate({ ...doc({}), modelId: "URX44Vé—" });
    expect(r.stderr).not.toContain("Traceback");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("model: URX44Vé—");
  });

  // The app's loader drops one leading byte-order mark, so a document saved with one has to
  // read the same here as it does there.
  it("reads a document behind a byte-order mark as the app does", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const dir = mkdtempSync(join(tmpdir(), "urx-plan-tool-bom-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const text = JSON.stringify(doc({ type: 0, params: { revxLpf: 40 } }));
    const run = (body) => {
      const file = join(dir, "plan.json");
      writeFileSync(file, body);
      return spawnSync(python, [TOOL, "validate", file], { encoding: "utf8" });
    };
    expect(() => deserializeDocument("\uFEFF" + text)).not.toThrow();
    const plain = run(text);
    const bom = run("\uFEFF" + text);
    expect(bom.status, bom.stderr).toBe(0);
    expect(bom.stdout).toBe(plain.stdout);
    expect(bom.stderr).toBe(plain.stderr);
  });

  it("writes a warning's dash as the character, not as its escape", () => {
    const r = validate({ ...doc({}), connections: "x" });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stderr).toContain("connections is not an array — the app loads the plan with no wires at all");
  });
});

// Every other case asks the session rather than the command line, so the session has to give
// the command line's answer: the exit status, stdout and stderr, line endings aside, for a clean
// document, one with warnings carrying a non-ASCII dash, one the tool refuses, the url command,
// an argument argparse rejects and a file that does not exist. The last one's traceback names
// the driver's own frames, so it is compared by its exception line rather than by its text.
describe.skipIf(!python)("the pin's one-process driver", () => {
  const dir = mkdtempSync(join(tmpdir(), "urx-plan-tool-session-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const lf = (s) => s.replace(/\r\n/g, "\n");
  const both = (argv) => {
    const cli = spawnSync(python, [TOOL, ...argv], { encoding: "utf8" });
    return { cli: { status: cli.status, stdout: lf(cli.stdout), stderr: lf(cli.stderr) }, session: runTool(...argv) };
  };
  const write = (name, plan) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(plan));
    return file;
  };
  const DOCS = [
    ["a clean document", doc({ type: 0, params: { revxLpf: 40 } }), 0],
    ["a document with warnings", { ...doc({}), connections: "x" }, 0],
    ["a document the tool refuses", { ...doc({}), modelId: "URX44Vé—" }, 1],
  ];

  for (const [name, plan, status] of DOCS)
    for (const cmd of ["validate", "url"])
      it(`answers ${cmd} on ${name} as the command line does`, () => {
        const { cli, session } = both([cmd, write("plan.json", plan)]);
        expect(cli.status).toBe(status);
        expect(session).toEqual(cli);
      });

  it("answers an argument argparse rejects as the command line does", () => {
    const { cli, session } = both(["validate"]);
    expect(cli.status).toBe(2);
    expect(session).toEqual(cli);
  });

  it("answers a file that does not exist with the command line's status and exception", () => {
    const { cli, session } = both(["validate", join(dir, "absent.json")]);
    const raised = (s) => s.trimEnd().split("\n").at(-1);
    expect(cli.status).toBe(1);
    expect(session.status).toBe(cli.status);
    expect(session.stdout).toBe(cli.stdout);
    expect(raised(session.stderr)).toBe(raised(cli.stderr));
    expect(raised(cli.stderr)).toMatch(/^FileNotFoundError: /);
  });
});

// Python's JSON reader also takes NaN, Infinity and -Infinity, which the app's JSON.parse refuses,
// and it reads an overflowing literal such as -1e400 as an infinity that a re-serialisation writes
// back as -Infinity. So both halves of the tool are asked of the same TEXT — written by hand, since
// JSON.stringify can spell none of these — against the app: `validate`'s exit code against whether
// the app's deserialize takes the file, and the link `url` prints against the file it was made
// from, whose own spelling of every number it carries.
describe.skipIf(!python)("plan_tool.py on a number the two JSON readers disagree about", () => {
  const dir = mkdtempSync(join(tmpdir(), "urx-plan-tool-json-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const head = `"format":"urx-router-plan","version":${PLAN_VERSION},"modelId":"URX44V"`;
  const send = (level) =>
    `{${head},"connections":[{"from":"ch1:out","to":"bus.mix1:in","kind":"send","params":{"level":${level}}}]}`;
  const TEXTS = [
    ["a send level written as -Infinity", send("-Infinity")],
    ["a send level written as NaN", send("NaN")],
    ["a node param written as Infinity", `{${head},"connections":[],"nodeParams":{"ch1":{"level":Infinity}}}`],
    // Valid JSON, which the app reads as -Infinity and drops the wire for.
    ["a send level that overflows", send("-1e400")],
    ["a send level written in exponent form", send("-3.0e0")],
    ["a send level the app writes itself", send("-96.5")],
    ["a document cut short", send("-3").slice(0, -2)],
  ];

  const tool = (cmd, text) => {
    const file = join(dir, "plan.json");
    writeFileSync(file, text);
    return runTool(cmd, file);
  };
  const appRead = (text) => {
    try {
      return JSON.stringify(deserializeDocument(text).plan);
    } catch {
      return null;
    }
  };

  for (const [name, text] of TEXTS) {
    it(name, async () => {
      const fromFile = appRead(text);
      const checked = tool("validate", text);
      expect(checked.status === 0, `the app ${fromFile === null ? "refuses" : "loads"} it`).toBe(fromFile !== null);
      const linked = tool("url", text);
      if (fromFile === null) {
        // Refused as the app refuses a document: a report naming it, never a traceback.
        for (const run of [checked, linked]) {
          expect(run.status).toBe(1);
          expect(run.stdout).toContain("URX Router plan validation failed");
          expect(run.stdout).toContain("[notPlanFile] not JSON");
          expect(run.stderr).not.toContain("Traceback");
        }
        return;
      }
      expect(linked.status, linked.stderr).toBe(0);
      const decoded = await decodePlanParam(new URL(linked.stdout.trim()).searchParams.get("plan"));
      expect(decoded, "the link carries the file's own text").toBe(text);
      expect(appRead(decoded), "the app reads the plan from the link that it reads from the file").toBe(fromFile);
    });
  }

  // The overflow is the case a re-serialised link gets wrong, and it is one only while the app
  // reads the file as a dropped wire rather than refusing it; the app's own spelling is the control.
  it("is asked of a document the app loads with the wire dropped", () => {
    expect(JSON.parse(appRead(send("-1e400"))).connections).toEqual([]);
    expect(JSON.parse(appRead(send("-96.5"))).connections).toHaveLength(1);
  });
});

describe.skipIf(!python)("plan_tool.py (CPython) agrees with the app's loader", () => {
  const dir = mkdtempSync(join(tmpdir(), "urx-plan-tool-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  for (const [name, fx, changes, warns] of CASES) {
    it(name, async () => {
      const plan = doc(fx);
      // The app's answer first: a case that stopped exercising the loader would otherwise
      // pass by agreeing with a tool that also says nothing.
      expect(await appChanges(plan), "the app rewrites this document").toBe(changes);
      expect(toolPaths(dir, plan).length > 0, "the tool warns about it").toBe(warns);
    });
  }

  // The advisory that stops a plan author destroying an effect. Writing the FX section makes
  // the unit refill that effect's array with the type's defaults, and it is not recoverable —
  // and the selector goes out whether or not the document names a type, since an absent one
  // resolves to the channel's factory type. Asked about the `type` KEY instead, a plan saying
  // only `{ "level": 80 }` was silently in that class.
  it("warns on the effect section's presence, not on a named type", () => {
    const named = toolWarnings(dir, doc({ type: 0, level: 80 }));
    const unnamed = toolWarnings(dir, doc({ level: 80 }));
    for (const [what, out] of [
      ["a named type", named],
      ["no type named", unnamed],
    ]) {
      expect(out, what).toContain("resets that effect's parameters on the device");
    }
    // …and the one without a type says so, since the author did not write the selector.
    expect(unnamed).toContain("names no type");
    expect(named).not.toContain("names no type");

    // …and the other side of the same fact, which silence used to hide: a plan that omits the
    // section does not leave the channel alone, since the app fills in its factory effect and
    // the write sends that. The advisory is a different line — the section is not present to
    // reset — and it has to be there, or an author reads the absence of a warning as safety.
    const omitted = { ...doc({}), nodeParams: { "bus.fx1": { level: -10 } } };
    const quiet = toolWarnings(dir, omitted);
    expect(quiet).not.toContain("resets that effect's parameters");
    expect(quiet).toContain("carry no usable fxEffect");
    expect(quiet, "the channel it names is the one the document left out").toContain("bus.fx1");
  });

  // The two advisories a plan with `fxEffect.params` used to draw at once said opposite
  // things: "selecting an FX type resets that effect's parameters" and "omit to keep its
  // current value". Following the second — omitting the params and keeping the section —
  // writes the selector and every slot, which resets the effect the author meant to keep.
  // The shared advice is TRUE of the other two raw maps, and that is what makes this a
  // pair rather than a wording fix: `ssmcs` and `insertFxParams` write only the keys a plan
  // carries, so it stays on them and comes off FX.
  it("does not tell an FX plan to omit the params, and still tells an SSMCS plan to", () => {
    const KEEP = "omit to keep its current value";
    const fx = toolWarnings(dir, doc({ type: 0, params: { revxLpf: 40 } }));
    expect(fx).not.toContain(KEEP);
    // Nor the version that survived it: omitting the SECTION keeps nothing either, since the
    // loader completes what a document leaves out. An advisory offering that as the way to
    // preserve the effect sends an author to the one thing that does not preserve it.
    expect(fx).not.toContain("omit the whole fxEffect section to keep");
    expect(fx).toContain("neither does omitting the whole section");

    // The control, on the same run: the shared advice is not simply gone.
    const both = {
      ...doc({ type: 0, params: { revxLpf: 40 } }),
      nodeParams: {
        "bus.fx1": { fxEffect: { type: 0, params: { revxLpf: 40 } } },
        ch1: { ssmcs: { outGain: 10 } },
      },
    };
    const out = toolWarnings(dir, both);
    expect(out).toContain("SSMCS channel strip (raw curve values) — verify on the device");
    // …and the FX node is not the one carrying it.
    for (const line of out.split(/\r?\n/).filter((l) => l.includes("verify on the device,"))) {
      expect(line, "the raw-map advice reaches no FX node").not.toContain("bus.fx");
    }
  });

  // What this tool must NOT do is decide whether omitting a raw key keeps the unit's value.
  // What it models of the write path is one question — whether a linked pair's two members
  // would be written the same way — and that answer depends on things nothing in it knows:
  // the channel's comp/EQ mode (SSMCS values are sent in one mode
  // and in no other), which family the selector names (a slot keyed under another family is
  // never sent), what the loader turns a bare slot number into with no selector present, and
  // which slots the unit recomputes for itself.
  //
  // A conditional version WAS written, and three of its branches contradicted the app: it
  // warned that the unit would recompute a strip the plan never sends, fired on a foreign
  // family's switch key, and told an author that bare slots would be sent "once this plan
  // selects an effect" when the loader had already dropped them. So the pin is the shape of
  // the answer rather than any one branch: the sentence is the SAME whatever else the plan
  // writes, which is what a tool with no emit model can honestly say.
  it("says the same thing about a raw map whatever else the plan writes", () => {
    const ch = (np) => ({ ...doc({}), nodeParams: { ch1: np } });
    const line = (out, note) =>
      out
        .split(/\r?\n/)
        .filter((l) => l.includes(note))
        .join("|");
    const SSMCS = "SSMCS channel strip (raw curve values)";
    const ENGINE = "insert-FX engine parameters (raw slot values)";
    const SHAPES = [
      // Each pair is a plan the reverted branches answered DIFFERENTLY.
      [SSMCS, { ssmcs: { outGain: 10 } }],
      [SSMCS, { ssmcs: { morphing: 60, outGain: 10 } }],
      [SSMCS, { compEqType: 1, ssmcs: { morphing: 60, outGain: 10 } }],
      [SSMCS, { ssmcs: { sweetSpotData: 3, outGain: 10 } }],
      [ENGINE, { insertFxParams: { "mbc:8": 4 } }],
      [ENGINE, { insertFxParams: { 8: 4 } }],
      [ENGINE, { insertFx: 1793, insertFxParams: { "compander:1": 5 } }],
      [ENGINE, { insertFx: 1793, insertFxParams: { "mbc:6": 1 } }],
      [ENGINE, { insertFx: 1792, insertFxParams: { "mbc:6": 1, "mbc:8": 4 } }],
      [ENGINE, { insertFx: 1792, insertFxParams: { 6: 1, 8: 4 } }],
      [ENGINE, { insertFx: 512, insertFxParams: { "pitch:34": 1 } }],
    ];
    const said = new Map();
    for (const [note, np] of SHAPES) {
      const got = line(toolWarnings(dir, ch(np)), note);
      expect(got, `${note}: ${JSON.stringify(np)}`).not.toBe("");
      said.set(note, (said.get(note) ?? new Set()).add(got));
    }
    for (const [note, variants] of said) {
      expect([...variants], `${note} is said one way`).toHaveLength(1);
      // …and the one way it is said makes no promise about omission.
      expect([...variants][0]).toContain("Omitting a key is NOT a way to keep the unit's value");
      expect([...variants][0]).not.toContain("recompute");
    }
    // The advice it does keep, which needs no emit model: the selector reset, unchanged.
    expect(toolWarnings(dir, ch({ insertFx: 1793 }))).toContain(
      "selecting an insert effect resets that effect's parameters on the device",
    );
  });

  // The gap, as a count. It was two — a number outside its parameter's window and a type no
  // channel offers, both needing the FX channel's catalogue — and models.json carries that
  // catalogue now, so it is NONE. Asserted as a number rather than deleted: a table of cases
  // where the app rewrites and the tool says nothing is exactly what the whole file exists to
  // keep at zero, and a row that stops warning tomorrow has to land here rather than passing
  // as one more green case.
  //
  // What it counts is the ROWS, which is the whole of what it can say: a document nobody wrote
  // a row for is not a row that stopped warning. The app's emptied-group rule went unmodelled
  // underneath a count reading zero, and what found it was asking a class rather than adding a
  // row — so this is a ratchet over the table and not a statement about the tool's coverage.
  it("leaves no row the app rewrites and the tool passes over", () => {
    expect(CASES.filter(([, , changes, warns]) => changes && !warns).map(([name]) => name)).toEqual([]);
  });

  // The third stage the answers above rest on. `appChanges` asks what the SANITISER does to a
  // document's own values, which is only the tool's claim while the fill leaves those alone —
  // it completes absences, and a fill that altered a written value would make every verdict in
  // the table above describe a load the app no longer performs.
  it("completes a document without altering what it wrote", async () => {
    for (const [name, fx] of CASES.map(([n, f]) => [n, f])) {
      const plan = doc(fx);
      const two = (await appLoad(plan, false)).nodeParams[NODE]?.fxEffect;
      const three = (await appLoad(plan, true)).nodeParams[NODE]?.fxEffect;
      const after = leavesOf(three);
      for (const [path, value] of leavesOf(two)) expect(after.get(path), `${name} · ${path}`).toEqual(value);
    }
    // The positive control: the fill does add. Without it the loop above passes on two
    // identical objects and states nothing about a stage that ran.
    const plan = doc({ type: 0 });
    expect(leavesOf((await appLoad(plan, true)).nodeParams[NODE]?.fxEffect).size).toBeGreaterThan(
      leavesOf((await appLoad(plan, false)).nodeParams[NODE]?.fxEffect).size,
    );
  });

  // What the fill costs, said to the author before they hand the plan over. Silence used to be
  // how a plan preserved a channel; a document that names none of these three now writes the
  // factory value over whatever the unit holds, and the insert-FX one CLEARS the effect.
  it("names each selector a document leaves out", () => {
    const bare = { format: "urx-router-plan", version: PLAN_VERSION, modelId: "URX44V", connections: [] };
    const out = toolWarnings(dir, bare);
    expect(out).toContain("carry no usable fxEffect");
    expect(out).toContain("carry no usable insertFx");
    // The SSMCS strip is conditional: the factory comp/EQ order sends none of it, so only a
    // document that selects the order and omits the values is warned about.
    expect(out).not.toContain("carry no usable ssmcs");
    const ssmcs = { ...bare, nodeParams: { ch1: { compEqType: 1 } } };
    expect(toolWarnings(dir, ssmcs)).toContain("select the SSMCS comp/EQ order and carry no usable ssmcs");
    // …and a document that carries the strip is not told about it.
    const dialled = { ...bare, nodeParams: { ch1: { compEqType: 1, ssmcs: { outGain: 10 } } } };
    expect(toolWarnings(dir, dialled)).not.toContain("carry no usable ssmcs");
  });

  // Each of the three asks whether the document carries a value the app can USE. A key holding
  // the wrong kind of thing is dropped on load and completed from the factory, which lands
  // exactly where an absent key lands — so a rule reading the key's PRESENCE tells the author
  // the opposite of what the write does, on the document most likely to have got it wrong.
  it.each([
    ["a number where the effect object goes", { "bus.fx1": { fxEffect: 5 } }, "carry no usable fxEffect", true],
    ["an effect object the app removes", { "bus.fx1": { fxEffect: {} } }, "carry no usable fxEffect", true],
    [
      "an effect the document wrote",
      { "bus.fx1": { fxEffect: { type: 0 } } },
      "bus.fx1, bus.fx2: carry no usable fxEffect",
      false,
    ],
    // The insert-FX list alone names ch4 beside bus.stereo; the name list puts the stereo channels between.
    ["a boolean where the selector goes", { ch1: { insertFx: true } }, "ch1, ch2, ch3, ch4, bus.stereo", true],
    ["a selector the document wrote", { ch1: { insertFx: 1793 } }, "ch1, ch2, ch3, ch4, bus.stereo", false],
  ])("%s", (_name, nodeParams, needle, warned) => {
    const out = toolWarnings(dir, {
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams,
    });
    expect(out.includes(needle)).toBe(warned);
  });

  // A STEREO-linked MONO IN pair holds ONE insert effect between its two channels, and
  // plan-schema.md tells an author to put the same value on both members for exactly that
  // reason — the app fills an omitted one with No Effect and the write would then clear the
  // pair. So the pair has to claim its slot once here, as `insertFxCensus` counts it, or the
  // tool scolds the document the skill just asked for and points at a fix that breaks it.
  // The unlinked pair is the control: without it, a census that stopped reporting collisions
  // at all would satisfy the first half.
  it("counts a STEREO-linked pair as one holder of the insert-FX slot", () => {
    const pair = (ch1) => ({
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1, ch2: { insertFx: 1793 } },
    });
    const slot = "select into the one device-wide compander slot";
    expect(toolWarnings(dir, pair({ stereoLink: true, insertFx: 1793 }))).not.toContain(slot);
    expect(toolWarnings(dir, pair({ insertFx: 1793 })), "the control: an unlinked pair").toContain(slot);
    // The flag is the pair's, held on the primary — set on the SECOND member it names no
    // pair state at all, so the two still collide.
    expect(
      toolWarnings(dir, {
        format: "urx-router-plan",
        version: 2,
        modelId: "URX44V",
        connections: [],
        nodeParams: { ch1: { insertFx: 1793 }, ch2: { stereoLink: true, insertFx: 1793 } },
      }),
      "stereoLink on the partner is not the pair's flag",
    ).toContain(slot);
    // …and an unrelated channel is still held against the pair.
    expect(
      toolWarnings(dir, {
        format: "urx-router-plan",
        version: 2,
        modelId: "URX44V",
        connections: [],
        nodeParams: { ch1: { stereoLink: true, insertFx: 1793 }, ch2: { insertFx: 1793 }, ch3: { insertFx: 1794 } },
      }),
      "the pair holds the slot against ch3",
    ).toContain(slot);
  });

  // The pair collapse above must not swallow a pair that disagrees with ITSELF. The unit
  // keeps one selector, one bypass and one engine for a linked pair, so two different values
  // describe no state it can be in — the app refuses such a document, and the tool whose whole
  // claim is "clean here means the app loads it unchanged" has to refuse it too, with a
  // non-zero exit rather than a warning.
  it("fails a STEREO-linked pair whose two members disagree", () => {
    const pair = (ch1, ch2) => ({
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1, ch2 },
    });
    const run = (plan) => {
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      return runTool("validate", file);
    };

    for (const [name, ch1, ch2] of [
      ["the selector", { stereoLink: true, insertFx: 1793 }, { insertFx: 1794 }],
      ["the bypass", { stereoLink: true, insertFx: 1793, insertFxOn: true }, { insertFx: 1793, insertFxOn: false }],
      [
        // Slot 6 is the compander's Threshold. Slot 0 is the engine's type id, which the
        // write never sends, so a pair differing only there is one the unit can satisfy.
        "the engine values",
        { stereoLink: true, insertFx: 1793, insertFxParams: { 6: -1200 } },
        { insertFx: 1793, insertFxParams: { 6: -1300 } },
      ],
      ["one side omitted", { stereoLink: true, insertFx: 1793, insertFxOn: true }, {}],
    ]) {
      const r = run(pair(ch1, ch2));
      expect(r.status, `${name}: ${r.stdout}`).not.toBe(0);
      expect(r.stdout, name).toContain("[insertFxPair] ch1 / ch2");
    }

    // The controls, both directions: an agreeing pair passes, and an UNLINKED pair holding
    // two different effects is two channels rather than a contradiction.
    expect(run(pair({ stereoLink: true, insertFx: 1793 }, { insertFx: 1793 })).status).toBe(0);
    expect(run(pair({ insertFx: 1793 }, { insertFx: 1794 })).status).toBe(0);
    // …and a disagreeing pair gets its slot collision back, which the collapse had removed.
    expect(run(pair({ stereoLink: true, insertFx: 1793 }, { insertFx: 1794 })).stderr).toContain(
      "select into the one device-wide compander slot",
    );
  });

  // The pair verdict is a JUDGEMENT about the written state, and the two implementations
  // reach it independently — one over the sanitised plan through the emit path, one over raw
  // JSON. So they are asked the same corpus and have to agree case by case, which is the only
  // thing that catches a divergence at a JSON type boundary: `null` against an omitted key,
  // `true` against `1`, an off-menu selector against No Effect. Each of those is a pair the
  // unit CAN satisfy or cannot, and a checker that answers differently from the app either
  // refuses a document the app loads or clears one the app refuses.
  const PAIR_CORPUS = [
    // — the unit cannot satisfy these —
    ["two selectors", { stereoLink: true, insertFx: 1793 }, { insertFx: 1794 }, false],
    [
      "two bypasses",
      { stereoLink: true, insertFx: 1793, insertFxOn: true },
      { insertFx: 1793, insertFxOn: false },
      false,
    ],
    // Slot 6 is the compander's Threshold — a slot the family actually WRITES. Slot 0 is the
    // engine's type id and the write skips it, so a document differing only there is one the
    // unit can satisfy; picking it here would have asserted the opposite of the rule.
    [
      "two engine values",
      { stereoLink: true, insertFx: 1793, insertFxParams: { 6: -1200 } },
      { insertFx: 1793, insertFxParams: { 6: -1300 } },
      false,
    ],
    [
      "an engine value the write skips",
      { stereoLink: true, insertFx: 1793, insertFxParams: { 0: 12 } },
      { insertFx: 1793, insertFxParams: { 0: 13 } },
      true,
    ],
    ["one side omitted", { stereoLink: true, insertFx: 1793, insertFxOn: true }, {}, false],
    // — the unit CAN satisfy these, so neither may refuse —
    // An off-menu selector is No Effect on the wire, which is what the partner holds.
    ["an off-menu selector beside No Effect", { stereoLink: true, insertFx: 4242 }, { insertFx: -1 }, true],
    // The bypass is sent as `? 1 : 0`, so every truthy value is one bypass.
    ["true against 1", { stereoLink: true, insertFx: 1793, insertFxOn: true }, { insertFx: 1793, insertFxOn: 1 }, true],
    [
      "false against 0",
      { stereoLink: true, insertFx: 1793, insertFxOn: false },
      { insertFx: 1793, insertFxOn: 0 },
      true,
    ],
    // `null` is dropped by the load-time sanitiser, which leaves the factory value — the
    // same thing an omitted key leaves.
    ["null against omitted", { stereoLink: true, insertFxOn: null }, {}, true],
    ["null against the factory value", { stereoLink: true, insertFxOn: null }, { insertFxOn: false }, true],
    // The boundary that `null` does NOT reach: a leaf the sanitiser drops but that is TRUTHY
    // if it is read raw. The app drops it and the factory false stands; anything comparing
    // the JSON as written calls it a bypass that is on.
    [
      "a dropped truthy bypass against the factory value",
      { stereoLink: true, insertFx: 1793, insertFxOn: "on" },
      { insertFx: 1793, insertFxOn: false },
      true,
    ],
    // With No Effect selected the unit ignores the switch, so the bypass is never sent and
    // the two members cannot disagree about it.
    [
      "two bypasses under No Effect",
      { stereoLink: true, insertFx: -1, insertFxOn: true },
      { insertFx: -1, insertFxOn: false },
      true,
    ],
    // Engine values under a family the selector does not name are not sent either.
    [
      "engine values of another family",
      { stereoLink: true, insertFx: 1793, insertFxParams: { "amp:3": 12 } },
      { insertFx: 1793, insertFxParams: { "amp:3": 99 } },
      true,
    ],
    ["both agree", { stereoLink: true, insertFx: 1793, insertFxOn: true }, { insertFx: 1793, insertFxOn: true }, true],
    ["neither names one", { stereoLink: true }, {}, true],
    // The control for the whole table: unlinked, the two channels are independent.
    ["unlinked and different", { insertFx: 1793 }, { insertFx: 1794 }, true],
  ];

  // …and the same question asked of EVERY channel selector rather than of one. The hand-written
  // table above reached the engine values through the compander alone, whose namespace happens
  // to equal its resource-slot name — so a validator keying the namespace off that name agreed
  // with the app on every case in it and ignored all four guitar amps and Pitch Fix. The
  // selectors come from the app's own catalogue, so one added tomorrow is asked the same three
  // questions the day it ships.
  const INPUT_SELECTORS = INSERT_FX_OPTIONS.filter((o) => o.slot).map((o) => o.value);
  // Read from the file the TOOL reads, not from the app's own model: the question is whether
  // the generated data and the app agree, so taking it from the app would answer itself.
  const SPACE = JSON.parse(readFileSync(join(ROOT, ".claude/skills/urx-routing-planner/scripts/models.json"), "utf8"))
    .URX44V.insertFxParamSpace;

  it("asks every channel selector, in its own namespace", () => {
    expect(INPUT_SELECTORS.length, "the catalogue has to carry some").toBeGreaterThan(1);
    // The families must not all be the same word, or the case below cannot tell a namespace
    // from a resource-slot name — which is exactly the blind spot it exists for.
    expect(new Set(INPUT_SELECTORS.map((v) => SPACE[String(v)]?.family)).size).toBeGreaterThan(1);

    for (const selector of INPUT_SELECTORS) {
      const space = SPACE[String(selector)];
      expect(space, `selector ${selector} has a namespace`).toBeDefined();
      // Two values that survive the write: translate bounds every engine slot to the range
      // its own control declares, so a pair of numbers outside it arrives as one value and
      // the "differing" half below would assert nothing. The ends of the range are the two
      // that are always representable and always distinct.
      const spec = insertFxWritableSlots(space.family).find((x) => x.rawMin !== x.rawMax);
      expect(spec, `selector ${selector} has a slot with a range`).toBeDefined();
      const [lo, hi] = [spec.rawMin, spec.rawMax];
      const slot = spec.slot;
      const def = space.slots.find((x) => x.slot === slot).def;
      const q = `${space.family}:${slot}`;
      const ask = (ch1, ch2) => {
        const plan = {
          format: "urx-router-plan",
          version: 2,
          modelId: "URX44V",
          connections: [],
          nodeParams: { ch1, ch2 },
        };
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        const loaded = deserialize(JSON.stringify(plan));
        expect(loaded).not.toBeNull();
        return {
          tool: r.status === 0,
          app: insertFxPairProblems(getModel("URX44V"), loaded).length === 0,
          stdout: r.stdout,
        };
      };

      // Qualified keys that DIFFER: both have to refuse.
      const differ = ask(
        { stereoLink: true, insertFx: selector, insertFxParams: { [q]: lo } },
        { insertFx: selector, insertFxParams: { [q]: hi } },
      );
      expect(differ.app, `the app, ${q} differing`).toBe(false);
      expect(differ.tool, `the tool, ${q} differing\n${differ.stdout}`).toBe(false);

      // The same value under the same key: both have to pass. Without this the case above
      // is satisfied by a checker that refuses every document carrying engine values.
      const same = ask(
        { stereoLink: true, insertFx: selector, insertFxParams: { [q]: lo } },
        { insertFx: selector, insertFxParams: { [q]: lo } },
      );
      expect(same.app, `the app, ${q} agreeing`).toBe(true);
      expect(same.tool, `the tool, ${q} agreeing\n${same.stdout}`).toBe(true);

      // A BARE key against the qualified one it is re-keyed into: one value, so both pass.
      const bare = ask(
        { stereoLink: true, insertFx: selector, insertFxParams: { [String(slot)]: lo } },
        { insertFx: selector, insertFxParams: { [q]: lo } },
      );
      expect(bare.app, `the app, bare ${slot} against ${q}`).toBe(true);
      expect(bare.tool, `the tool, bare ${slot} against ${q}\n${bare.stdout}`).toBe(true);

      // …and the rest of the decision table, which is about what the write LEAVES OUT or
      // NORMALISES. Each row is a document whose two members store different things and
      // reach the unit as one state, so a checker reproducing only "which slots exist"
      // refuses a plan the app loads.
      const rows = [
        // Past the same end of the range: both arrive as that end.
        [`below ${q} min`, { [q]: lo - 1 }, { [q]: lo }, true],
        [`above ${q} max`, { [q]: hi }, { [q]: hi + 1 }, true],
        // A boolean is not a finite number, so the write sends neither.
        [`boolean ${q} against boolean`, { [q]: true }, { [q]: false }, true],
        // …while a slot the document leaves out takes the type's default, which it does send.
        [`boolean ${q} against omitted`, { [q]: true }, {}, false],
        [`${q} at the type's default against omitted`, { [q]: def }, {}, true],
        // The control for the three above: inside the range, two numbers still differ.
        [`${q} inside the range`, { [q]: lo }, { [q]: hi }, false],
      ];
      for (const [name, p1, p2, ok] of rows) {
        const got = ask(
          { stereoLink: true, insertFx: selector, insertFxParams: p1 },
          { insertFx: selector, insertFxParams: p2 },
        );
        expect(got.app, `the app, ${name}`).toBe(ok);
        expect(got.tool, `the tool, ${name}\n${got.stdout}`).toBe(ok);
      }
    }
  });

  // The loader drops an engine leaf that is neither a boolean nor a finite number, and every
  // question below it — which key answers for a slot, whether the driver gate is on, whether
  // anything is sent at all — has to be asked AFTER that. Read off the raw JSON instead, a
  // dropped key hides the bare key the app falls through to and gates a suppression the app
  // never applies. Both directions are here: a pair the CLI must not refuse, and one it must
  // not clear.
  it.each([
    // "Nothing is sent" has one meaning, however the document spells it.
    ["an empty map against an omitted one", { insertFx: 1793, insertFxParams: {} }, { insertFx: 1793 }, true],
    [
      "a map of only dropped leaves against an omitted one",
      { insertFx: 1793, insertFxParams: { "compander:6": null, "compander:7": "x" } },
      { insertFx: 1793 },
      true,
    ],
    // A dropped qualified key must not hide the bare key the app uses instead.
    [
      "a null qualified key beside a valid bare one",
      { insertFx: 512, insertFxParams: { "pitch:16": null, 16: 5 } },
      { insertFx: 512, insertFxParams: { 16: 5 } },
      true,
    ],
    // …and the control: a qualified key that SURVIVES does win over the bare one, so two
    // documents that differ only there still differ.
    [
      "a valid qualified key beside a different bare one",
      { insertFx: 512, insertFxParams: { "pitch:16": 5, 16: 1 } },
      { insertFx: 512, insertFxParams: { "pitch:16": 6, 16: 1 } },
      false,
    ],
    // A dropped gate is not a gate: the unit drives nothing, so the mask IS written and two
    // values for it are two states. This is the direction that matters most — the CLI
    // clearing a document the app refuses.
    [
      "a string gate with a mask note differing",
      { insertFx: 512, insertFxParams: { "pitch:34": "on", "pitch:22": 0 } },
      { insertFx: 512, insertFxParams: { "pitch:34": "on", "pitch:22": 1 } },
      false,
    ],
    [
      "a null gate with a mask note differing",
      { insertFx: 512, insertFxParams: { "pitch:34": null, "pitch:22": 0 } },
      { insertFx: 512, insertFxParams: { "pitch:34": null, "pitch:22": 1 } },
      false,
    ],
    // …and the control for those two: a gate that survives DOES suppress the mask.
    [
      "a surviving gate with a mask note differing",
      { insertFx: 512, insertFxParams: { "pitch:34": 1, "pitch:22": 0 } },
      { insertFx: 512, insertFxParams: { "pitch:34": 1, "pitch:22": 1 } },
      true,
    ],
    // …and not the Scale, which is written under the gate.
    [
      "a surviving gate with the Scale differing",
      { insertFx: 512, insertFxParams: { "pitch:34": 1, "pitch:16": 0 } },
      { insertFx: 512, insertFxParams: { "pitch:34": 1, "pitch:16": 1 } },
      false,
    ],
  ])("agrees with the app about %s", (_name, ch1, ch2, ok) => {
    const plan = {
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1: { stereoLink: true, ...ch1 }, ch2 },
    };
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const r = runTool("validate", file);
    const loaded = deserialize(JSON.stringify(plan));
    expect(loaded).not.toBeNull();

    expect(insertFxPairProblems(getModel("URX44V"), loaded).length === 0, `the app: ${_name}`).toBe(ok);
    expect(r.status === 0, `the tool: ${_name}\n${r.stdout}`).toBe(ok);
  });

  // A container where a SCALAR belongs. The document sanitiser is built for the nested groups
  // (`gate` is a record, `eqBands` an array, and an empty array survives it vacuously), so it
  // cannot tell one of those from a document that put a container in the bypass or in an
  // engine slot — and a container that reaches the plan is read as a JavaScript truth by
  // everything after it: `[]` is a bypass that is ON, and a container in Pitch Fix's MIDI
  // Control slot drops the Scale out of the write. The loader now takes them out of those two
  // fields, which is what lets one rule describe both sides.
  //
  // Driven over EVERY model, every one of its linked pairs and both document versions: the
  // pair rule is per pair and the re-keying is per version, so one model's CH1/2 at version 3
  // is one cell of that table rather than a sample of it.
  const CONTAINERS = [
    ["an empty array", []],
    ["an array of records", [{ a: 1 }]],
    ["a non-empty object", { a: 1 }],
  ];

  for (const modelId of MODEL_IDS) {
    const pairs = getModel(modelId).channelPairs;
    for (const [primary, partner] of pairs) {
      for (const version of [2, 3]) {
        it.each(CONTAINERS)(
          `agrees about ${modelId} ${primary}/${partner} v${version} carrying %s`,
          (_name, container) => {
            const ask = (ch1, ch2) => {
              const plan = {
                format: "urx-router-plan",
                version,
                modelId,
                connections: [],
                nodeParams: { [primary]: { stereoLink: true, ...ch1 }, [partner]: ch2 },
              };
              const file = join(dir, "plan.json");
              writeFileSync(file, JSON.stringify(plan));
              const r = runTool("validate", file);
              const loaded = deserialize(JSON.stringify(plan));
              expect(loaded).not.toBeNull();
              return {
                tool: r.status === 0,
                app: insertFxPairProblems(getModel(modelId), loaded).length === 0,
                stdout: r.stdout,
                warnings: r.stderr,
              };
            };

            // The bypass: a container is not a bypass that is on, so this is the factory
            // false the partner also has.
            const bypass = ask({ insertFx: 1793, insertFxOn: container }, { insertFx: 1793, insertFxOn: false });
            expect(bypass.app, `the app, bypass ${_name}`).toBe(true);
            expect(bypass.tool, `the tool, bypass ${_name}\n${bypass.stdout}`).toBe(true);

            // …and the control, so this does not pass on a checker that ignores the bypass:
            // a real bypass difference is still a contradiction.
            const real = ask({ insertFx: 1793, insertFxOn: true }, { insertFx: 1793, insertFxOn: false });
            expect(real.app, "the app, a real bypass difference").toBe(false);
            expect(real.tool, `the tool, a real bypass difference\n${real.stdout}`).toBe(false);

            // Pitch Fix's gate: a container there gates nothing, so the mask IS written and
            // two values for it are two states.
            const gate = ask(
              { insertFx: 512, insertFxParams: { "pitch:34": container, "pitch:22": 0 } },
              { insertFx: 512, insertFxParams: { "pitch:34": container, "pitch:22": 1 } },
            );
            expect(gate.app, `the app, pitch gate ${_name}`).toBe(false);
            expect(gate.tool, `the tool, pitch gate ${_name}\n${gate.stdout}`).toBe(false);

            // …and its control: a gate that IS a scalar still suppresses the mask.
            const scalarGate = ask(
              { insertFx: 512, insertFxParams: { "pitch:34": 1, "pitch:22": 0 } },
              { insertFx: 512, insertFxParams: { "pitch:34": 1, "pitch:22": 1 } },
            );
            expect(scalarGate.app, "the app, a scalar pitch gate").toBe(true);
            expect(scalarGate.tool, `the tool, a scalar pitch gate\n${scalarGate.stdout}`).toBe(true);

            // An engine slot that is a container carries no value, so it is the same as the
            // partner naming nothing there.
            const slot = ask({ insertFx: 1793, insertFxParams: { "compander:6": container } }, { insertFx: 1793 });
            expect(slot.app, `the app, engine slot ${_name}`).toBe(true);
            expect(slot.tool, `the tool, engine slot ${_name}\n${slot.stdout}`).toBe(true);

            // …and SAYING SO is the other half of the contract. A verdict of "clean" about a
            // document whose setting the app then removes is the shape this whole matrix was
            // blind to: the pair reads the same either way, so only the warning tells the
            // author their bypass or their engine value is not going to survive the load.
            // The path is compared, not just the fact of a warning, because the author's next
            // move is to go and look at it.
            expect(bypass.warnings, `the bypass warning names its path, ${_name}`).toContain(
              `node param ${primary}.insertFxOn:`,
            );
            // The MAP, not the slot: this document's only engine value is the container, so
            // the scalar-only stage empties the map and the app then removes it. Naming the
            // slot sends the author to a key inside something that is gone.
            expect(slot.warnings, `the engine-slot warning names its path, ${_name}`).toContain(
              `node param ${primary}.insertFxParams:`,
            );
            // The control: a SCALAR in either place is kept, so neither is warned about —
            // without it a checker warning on every document would satisfy the two above.
            expect(real.warnings, "a real bypass is not a dropped value").not.toContain(
              `node param ${primary}.insertFxOn:`,
            );
            expect(scalarGate.warnings, "a scalar gate is not a dropped value").not.toContain(
              `node param ${primary}.insertFxParams.`,
            );
          },
        );
      }
    }
  }

  // A pair's engine values compared as the unit takes them. The control package plans a compander's on its write
  // step, a tie going to the lower one (`viaPackageRaw` in translate.ts), so a value and one up to a half step above
  // it, or less than a half step below it, reach the unit as one and the pair agrees; one raw further either way is
  // the next step, and the pair disagrees. Over every model, each of its linked pairs, both companders and every slot
  // the bundled data gives a step, the app and the tool answer each document alike.
  {
    const DATA = JSON.parse(readFileSync(join(ROOT, ".claude/skills/urx-routing-planner/scripts/models.json"), "utf8"));
    for (const modelId of MODEL_IDS) {
      for (const [primary, partner] of getModel(modelId).channelPairs) {
        for (const selector of [1793, 1794]) {
          it(`agrees about ${modelId} ${primary}/${partner} ${selector} values within and past a half write step`, () => {
            const stepped = DATA[modelId].insertFxParamSpace[String(selector)].slots.filter(
              (s) => s.step !== undefined,
            );
            expect(stepped.length, "the companders' slots carry steps").toBeGreaterThan(0);
            for (const s of stepped) {
              // On the grid, with a whole step inside the range on either side.
              const base = s.rawMin + s.step;
              const half = s.step >> 1;
              for (const [other, same] of [
                [base, true],
                [base + half, true],
                [base + half + 1, false],
                [base - half + 1, true],
                [base - half, false],
              ]) {
                const plan = {
                  format: "urx-router-plan",
                  version: 3,
                  modelId,
                  connections: [],
                  nodeParams: {
                    [primary]: {
                      stereoLink: true,
                      insertFx: selector,
                      insertFxParams: { [`compander:${s.slot}`]: base },
                    },
                    [partner]: { insertFx: selector, insertFxParams: { [`compander:${s.slot}`]: other } },
                  },
                };
                const file = join(dir, "plan.json");
                writeFileSync(file, JSON.stringify(plan));
                const r = runTool("validate", file);
                const loaded = deserialize(JSON.stringify(plan));
                expect(loaded).not.toBeNull();
                const at = `slot ${s.slot}: ${base} / ${other}`;
                expect(insertFxPairProblems(getModel(modelId), loaded).length === 0, `the app, ${at}`).toBe(same);
                expect(r.status === 0, `the tool, ${at}\n${r.stdout}`).toBe(same);
              }
            }
          });
        }
      }
    }
  }

  // `insertFxParams` that is not a map at all, partitioned over the JSON types it could be.
  // The loader drops the whole field, and the author has to be told at THAT path — reporting
  // its slots says nothing about a document whose map was a string, and an array reaches the
  // loader intact (`eqBands` is an array, so the sanitiser keeps one), which is a second way
  // in to the same answer. The valid object is the control: it is kept, so it must not be
  // warned about, or a checker warning on every document would satisfy the rows above.
  it.each([
    ["a string", "not-a-map", true],
    ["a number", 7, true],
    ["a boolean", true, true],
    // The FALSY half of the same partition. `if (params)` in the loader is false for these,
    // so a truthiness check leaves them in the plan while the tool says they were dropped —
    // which is exactly the gap a matrix of `true` and `7` cannot see.
    ["a false boolean", false, true],
    ["a zero", 0, true],
    ["an empty string", "", true],
    ["null", null, true],
    ["an empty array", [], true],
    ["an array of records", [{ a: 1 }], true],
    ["an object of slots", { "compander:6": -1200 }, false],
  ])("agrees that insertFxParams as %s is dropped whole", (_name, value, dropped) => {
    const plan = {
      format: "urx-router-plan",
      version: PLAN_VERSION,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1: { insertFx: 1793, insertFxParams: value } },
    };
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const r = runTool("validate", file);
    const loaded = deserialize(JSON.stringify(plan));
    expect(loaded).not.toBeNull();

    // What the APP did with it, which is what the warning is a claim about.
    expect(loaded.nodeParams.ch1?.insertFxParams === undefined, `the app dropped it: ${_name}`).toBe(dropped);
    expect(r.stderr.includes("node param ch1.insertFxParams:"), `the tool says so: ${_name}`).toBe(dropped);
  });

  // The FX channel's own two repairs, which the tool could not see until models.json carried
  // the channel's menu and what each control admits. Both sides are asked the same documents
  // and have to name the same paths: the app REPORTS them (`paramRangeProblems`) and the tool
  // WARNS about them, and a plan the tool calls clean must not be one the app repairs.
  //
  // The admitted set is the CONTROL's, so the rows walk all three kinds — a slider's window,
  // a select's option list and a toggle's two states — because bounding everything against a
  // range is the mistake the app's own note records.
  //
  // One tool process per value, so the run is as long as process starts are slow — and on
  // Windows each costs more than it does on Linux, which takes this past the suite's default
  // budget.
  it("agrees with the app about the FX repairs that need the channel's catalogue", () => {
    const FX = JSON.parse(readFileSync(join(ROOT, ".claude/skills/urx-routing-planner/scripts/models.json"), "utf8"))
      .URX44V.fxChannels["bus.fx1"];
    expect(FX, "the generated data carries the channel").toBeDefined();

    const slider = Object.entries(FX.params).find(([, p]) => p.control === "slider" && p.rawMax !== undefined);
    const select = Object.entries(FX.params).find(([, p]) => p.control === "select" && (p.options ?? []).length > 1);
    const toggle = Object.entries(FX.params).find(([, p]) => p.control === "toggle");
    expect(slider, "a slider key").toBeDefined();
    expect(select, "a select key").toBeDefined();
    expect(toggle, "a toggle key").toBeDefined();

    const ask = (fxEffect) => {
      const plan = {
        format: "urx-router-plan",
        version: PLAN_VERSION,
        modelId: "URX44V",
        connections: [],
        nodeParams: { "bus.fx1": { fxEffect } },
      };
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const r = runTool("validate", file);
      const loaded = deserialize(JSON.stringify(plan));
      expect(loaded).not.toBeNull();
      return { app: paramRangeProblems(loaded), tool: r.stderr };
    };

    // A type the menu does not offer: the app DROPS it.
    const badType = ask({ type: 4242 });
    expect(
      badType.app.some((p) => p.key === "type" && p.action === "drop"),
      "the app drops the type",
    ).toBe(true);
    expect(badType.tool, "the tool names the type").toContain("bus.fx1.fxEffect.type");
    // …and a type it DOES offer is not reported, or the row above passes on a checker that
    // objects to every type.
    expect(
      ask({ type: FX.types[0] }).app.some((p) => p.key === "type"),
      "a legal type",
    ).toBe(false);
    expect(ask({ type: FX.types[0] }).tool).not.toContain("bus.fx1.fxEffect.type");

    // Each control kind, past what it admits and then inside it.
    for (const [name, [key, spec], past, inside] of [
      ["slider", slider, slider[1].rawMax + 1, slider[1].rawMax],
      ["select", select, Math.max(...select[1].options) + 1, select[1].options[0]],
      ["toggle", toggle, 2, 1],
    ]) {
      const over = ask({ type: FX.types[0], params: { [key]: past } });
      expect(
        over.app.some((p) => p.key === key && p.action === "bound"),
        `the app bounds ${name} ${key}=${past}`,
      ).toBe(true);
      expect(over.tool, `the tool names ${name} ${key}`).toContain(`bus.fx1.fxEffect.params.${key}`);

      const ok = ask({ type: FX.types[0], params: { [key]: inside } });
      expect(
        ok.app.some((p) => p.key === key),
        `the app leaves ${name} ${key}=${inside}`,
      ).toBe(false);
      expect(ok.tool, `the tool leaves ${name} ${key}`).not.toContain(`bus.fx1.fxEffect.params.${key}`);
      void spec;
    }

    // The VALUE, and not only the path. Asking whether each side MENTIONED the key is satisfied
    // by two sides that bound it to different numbers, which is what a rounding rule written
    // once in each language produces: JavaScript's `Math.round` is floor(x + 0.5) at every x, so
    // a half goes to +infinity and -2.5 is -2, while rounding away from zero makes it -3. Only a
    // key whose window reaches below zero can show it, and only at a half-integer — so the rows
    // walk the boundary rather than sampling it, and the window's own ends come from the
    // catalogue rather than being written here, where they would drift.
    const probes = (spec) => {
      const lo = spec.rawMin ?? 0;
      const hi = spec.rawMax ?? 0;
      // 0.49999999999999994 is the largest double below a half, and the one value that
      // separates `Math.round` from floor(x + 0.5): the addition carries to exactly 1.0, so
      // the second spelling answers 1 where the app answers 0.
      return [
        lo - 1,
        lo - 0.5,
        lo,
        lo + 0.5,
        lo + 1.5,
        -0.5,
        -1.5,
        -2.5,
        0.49999999999999994,
        0.5,
        1.5,
        2.5,
        hi - 0.5,
        hi,
        hi + 1,
      ];
    };
    let bounded = 0;
    for (const [key, spec] of Object.entries(FX.params)) {
      const values = spec.control === "select" ? [...spec.options, Math.max(...spec.options) + 1] : probes(spec);
      for (const raw of values) {
        const got = ask({ type: FX.types[0], params: { [key]: raw } });
        const app = got.app.find((p) => p.key === key && p.action === "bound");
        const line = got.tool.split(/\r?\n/).find((l) => l.includes(`params.${key}:`)) ?? "";
        // Either both leave it alone, or both name the same number.
        expect(Boolean(app), `both answer for ${key}=${raw}`).toBe(line !== "");
        if (app) {
          expect(line, `${key}=${raw} bounds to ${app.bound}`).toContain(`is bounded to ${app.bound}`);
          // …and under the sentence that says what the app DID with it. The number reads the
          // same under either heading, so asking only for it leaves a bounded value free to be
          // announced as a deletion — which is what it was.
          expect(line, `${key}=${raw} is reported as bounded`).toContain("the app bounds this value on load");
          bounded += 1;
        }
      }
    }
    // The positive control: the loop above is satisfied by a run in which nothing was ever
    // bounded, and every `toContain` in it would then have been asked of nothing.
    expect(bounded, "the probes reach values both sides repair").toBeGreaterThan(0);
  }, 120_000);

  // A group the app empties is REMOVED, not kept as a husk, and the key's disappearance is a
  // repair like any other. The walk over leaves cannot see it — an empty object has no leaf to
  // report — so `{"gate": {}}` and `{"gate": {"on": {}}}` both loaded changed while the tool
  // said nothing. It is one rule of the app's sanitiser rather than one site, so it is asked
  // here over every group a node can carry, with the shapes that must NOT fire beside them:
  // an array survives vacuously however empty it is, and a group keeping one usable leaf keeps
  // the group. The node's own params object is the boundary — the app leaves an emptied node
  // entry in place — so a rule reaching one key too far up would report every such node.
  it("agrees with the app about a group that sanitises to nothing", async () => {
    const SHAPES = [
      ["an empty FX parameter map", "bus.fx1", { fxEffect: { type: 0, params: {} } }, "bus.fx1.fxEffect.params"],
      ["an empty effect object", "bus.fx1", { fxEffect: {} }, "bus.fx1.fxEffect"],
      ["an empty engine map", "ch1", { insertFx: 1793, insertFxParams: {} }, "ch1.insertFxParams"],
      ["an empty SSMCS group", "ch1", { ssmcs: {} }, "ch1.ssmcs"],
      ["an empty gate group", "ch1", { gate: {} }, "ch1.gate"],
      ["an empty comp group", "ch1", { comp: {} }, "ch1.comp"],
      // The group is what the app removes, so the group is what has to be NAMED — `ch1.gate.on`
      // is a path that no longer exists to be repaired, which is the whole reason the rule is
      // asked before the walk descends rather than inside it.
      ["a group whose only leaf is a container", "ch1", { gate: { on: {} } }, "ch1.gate"],
      ["a group emptied two levels down", "ch1", { gate: { on: { x: {} } } }, "ch1.gate"],
      // …and the shapes the same rule must leave alone.
      ["an empty band array", "ch1", { eqBands: [] }, null],
      ["an array of empty bands", "ch1", { eqBands: [{}] }, null],
      // An array is what holds THIS group up, which is the only way the array clause is
      // reached: the walk guards a group rather than an array, so a rule that stopped
      // counting arrays as survivors would report a group the app keeps and nothing else
      // here would notice.
      ["a group whose only leaf is an array", "ch1", { gate: { bands: [] } }, null],
      // The GROUP, not the array: an array holding a non-object does not survive, so nothing in
      // the group does and the app removes the whole key. (Expected as the array's own path
      // first — the assertion is what said otherwise, which is why it asks for the path.)
      ["a group whose array holds a non-object", "ch1", { gate: { bands: [1] } }, "ch1.gate"],
      ["a group that keeps one leaf", "ch1", { gate: { threshold: -20 } }, null],
      ["a node with no params at all", "ch1", {}, null],
      // The same class one section further in. `fxEffect` is held out of the general walk and
      // answered for FOUR key names, so a sibling key beside them reached no rule at all.
      [
        "an unknown FX key holding an empty container",
        "bus.fx1",
        { fxEffect: { type: 0, foo: {} } },
        "bus.fx1.fxEffect.foo",
      ],
      ["an unknown FX key holding a string", "bus.fx1", { fxEffect: { type: 0, foo: "x" } }, "bus.fx1.fxEffect.foo"],
      ["an unknown FX key holding a bad array", "bus.fx1", { fxEffect: { type: 0, foo: [1] } }, "bus.fx1.fxEffect.foo"],
      ["an unknown FX key holding an empty array", "bus.fx1", { fxEffect: { type: 0, foo: [] } }, null],
      ["an unknown FX key holding a number", "bus.fx1", { fxEffect: { type: 0, foo: 5 } }, null],
    ];
    for (const [name, node, np, path] of SHAPES) {
      const plan = { ...doc({}), nodeParams: { [node]: np } };
      const loaded = await appLoad(plan, false);
      // What the APP did, which is what the warning is a claim about.
      expect(JSON.stringify(loaded.nodeParams[node]) !== JSON.stringify(np), `the app rewrites ${name}`).toBe(
        path !== null,
      );
      // …and WHERE the tool says it. A count is satisfied by a version that names a path the
      // repair no longer has anything to do with.
      expect(toolPaths(dir, plan), `the tool says so: ${name}`).toEqual(path === null ? [] : [path]);
    }
  });

  // `__proto__` is not a key the app keeps, at any level, and the sanitiser strips it before
  // anything reads the record. The survival rule already knew that — a group whose only key is
  // `__proto__` sanitises to nothing — but the WALK did not, so one sitting beside a surviving
  // leaf was removed at the load with nothing reporting it.
  //
  // Built as TEXT rather than as an object: written as an object literal, `__proto__:` sets the
  // prototype and never becomes an own property, so the document under test would not carry the
  // key at all and the case would measure nothing. (It did, the first time it was asked.)
  it("agrees with the app about a __proto__ key", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { paramRangeProblems: prp, applyParamRange } = await import("../src/core/plan-validate.ts");
    const text = (nodeParams) =>
      `{"format":"urx-router-plan","version":${PLAN_VERSION},"modelId":"URX44V",` +
      `"positions":{},"connections":[],"nodeParams":${nodeParams}}`;

    const ROWS = [
      ["beside a surviving leaf", '{"ch1":{"gate":{"__proto__":1,"on":true}}}', "ch1", true],
      ["at the node params level", '{"ch1":{"__proto__":1,"gate":{"on":true}}}', "ch1", true],
      ["holding a container", '{"ch1":{"__proto__":{"a":1},"gate":{"on":true}}}', "ch1", true],
      // …already reported before this rule, since the group it is alone in sanitises to nothing.
      ["as a group's only key", '{"ch1":{"gate":{"__proto__":true}}}', "ch1", true],
      // The control: the same documents without the key are left alone by both sides.
      ["no such key", '{"ch1":{"gate":{"on":true}}}', "ch1", false],
    ];
    for (const [name, np, node, removes] of ROWS) {
      const doc = text(np);
      const loaded = deserializeDocument(doc).plan;
      applyParamRange(loaded, prp(loaded));
      const wrote = JSON.parse(np)[node];
      expect(JSON.stringify(loaded.nodeParams[node]) !== JSON.stringify(wrote), `the app rewrites ${name}`).toBe(
        removes,
      );

      const file = join(dir, "plan.json");
      writeFileSync(file, doc);
      const r = runTool("validate", file);
      expect(r.status, r.stdout).toBe(0);
      const said = r.stderr.split(/\r?\n/).some((l) => l.startsWith("WARNING: node param "));
      expect(said, `the tool says so: ${name}`).toBe(removes);
    }

    // A node id the app never builds, which is the same rule one level up.
    const asNode = text('{"__proto__":{"gate":{"on":true}},"ch1":{"gate":{"on":true}}}');
    const loaded = deserializeDocument(asNode).plan;
    expect(Object.keys(loaded.nodeParams), "the app builds no such node").not.toContain("__proto__");
    const file = join(dir, "plan.json");
    writeFileSync(file, asNode);
    expect(runTool("validate", file).stderr).toContain("node param __proto__");
  });

  // The REMOVAL UNIT, derived rather than written down. Every case above names the path it
  // expects, which is an expectation that can be wrong in the same direction as the code —
  // and was: a leaf inside a section the app had deleted was reported at the leaf, so a plan
  // author repairing it would have been sent to a path that no longer exists, and repairing it
  // would leave the empty parent for the next run to report.
  //
  // So this asks the app what it removed instead of being told. The SHALLOWEST absent path is
  // the unit: when a container is gone its children are not separate removals. The two sides
  // have to produce the same set, which is a stronger statement than either "something was
  // said" or "this path was said" — it also fails when the tool names a path the app kept.
  it("names the same removals the app makes, at the same granularity", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { paramRangeProblems: prp, applyParamRange } = await import("../src/core/plan-validate.ts");

    // An array is walked by index, since a band's own key can be what the load removes.
    const removed = (wrote, got, path, out) => {
      if (wrote === null || typeof wrote !== "object") return out;
      for (const k of Object.keys(wrote)) {
        const here = path ? `${path}.${k}` : k;
        const has = got !== null && typeof got === "object" && Object.prototype.hasOwnProperty.call(got, k);
        if (!has) {
          // A bare engine slot is RE-KEYED under the selected family rather than removed: absent
          // under its own name and present under another. A rewrite, and not this question.
          const rekeyed =
            /\.insertFxParams$/.test(path) &&
            got !== null &&
            typeof got === "object" &&
            Object.keys(got).some((q) => q.endsWith(`:${k}`));
          if (!rekeyed) out.push(here);
          continue;
        }
        removed(wrote[k], got[k], here, out);
      }
      return out;
    };

    // Built as TEXT: a `__proto__` written in an object literal sets the prototype and never
    // becomes an own property, so half of these documents would not carry the key at all.
    const DOCS = [
      '{"bus.fx1":{"fxEffect":{"type":0,"params":{"reverbTime":{}}}}}',
      '{"bus.fx1":{"fxEffect":{"type":0,"params":{"reverbTime":{},"revxLpf":40}}}}',
      '{"bus.fx1":{"fxEffect":{"params":{}}}}',
      '{"bus.fx1":{"fxEffect":{"params":{"revxLpf":"x"}}}}',
      '{"bus.fx1":{"fxEffect":{"type":0,"params":{"__proto__":1}}}}',
      '{"bus.fx1":{"fxEffect":{"type":0,"params":{"__proto__":1,"revxLpf":40}}}}',
      '{"bus.fx1":{"fxEffect":{"type":0,"foo":{}}}}',
      '{"bus.fx1":{"fxEffect":{"__proto__":1,"type":0}}}',
      // The effect array's slot 1 goes at the load whatever it holds. Alone, it leaves the
      // section standing and empty, so the removal is the leaf and not the section.
      '{"bus.fx1":{"fxEffect":{"type":0,"on":true}}}',
      '{"bus.fx1":{"fxEffect":{"on":true}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"__proto__":1}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"__proto__":1,"6":5}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"6":"x"}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"6":"x","8":4}}}',
      // The engine map's three further stages, each of which can empty it: a slot value that
      // is not a scalar (stricter than the sanitiser, which keeps an array), and a BARE slot
      // with no family to be re-keyed onto.
      '{"ch1":{"insertFx":1793,"insertFxParams":{"compander:6":{}}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"compander:6":[]}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"compander:6":[{"a":1}]}}}',
      '{"ch1":{"insertFxParams":{"6":5}}}',
      '{"ch1":{"insertFx":-1,"insertFxParams":{"6":5}}}',
      '{"ch1":{"insertFx":9999,"insertFxParams":{"6":5}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"6":5,"8":"x"}}}',
      // A qualified key SURVIVES while a bare one beside it is dropped, which is the only
      // shape that reaches the per-slot half of the qualification stage: with every key bare
      // the map empties and is named whole, so nothing would say which slot went.
      '{"ch1":{"insertFxParams":{"compander:6":5,"8":3}}}',
      '{"ch1":{"insertFx":-1,"insertFxParams":{"compander:6":5,"8":3}}}',
      // …and the controls, each of which the app KEEPS, so a checker that reported the class
      // wholesale would fail here rather than passing every row above.
      '{"ch1":{"insertFxParams":{"compander:6":5}}}',
      '{"ch1":{"insertFx":-1,"insertFxParams":{"compander:6":5}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"6":5}}}',
      '{"ch1":{"insertFx":1793,"insertFxParams":{"compander:6":5,"compander:8":{}}}}',
      '{"ch1":{"gate":{"on":{}}}}',
      '{"ch1":{"gate":{"__proto__":1,"on":true}}}',
      '{"ch1":{"ssmcs":{}}}',
      // A value whose kind is not the factory value's at its path goes whole, named at that
      // path: an on/off or a group where a number belongs, a group or a list where an on/off
      // does, a scalar where a group does and a group where a list does. A group that is half
      // gone to the sanitiser is still named once, at the group.
      '{"in.micline_1_2":{"gainL":true}}',
      '{"in.micline_1_2":{"gainL":{"x":30}}}',
      '{"in.micline_1_2":{"gainL":{"x":1,"y":"s"}}}',
      '{"in.micline_1_2":{"gainL":[{}]}}',
      '{"ch1":{"hpf":{"x":true}}}',
      '{"ch1":{"comp":{"oneKnobLevel":true}}}',
      '{"ch1":{"eqOneKnob":true}}',
      '{"ch1":{"eqBands":{"a":{"b":1}}}}',
      '{"bus.stream":{"delay":true}}',
      '{"bus.mon1":{"phonesLevel":true}}',
      '{"in.micline_3_4":{"hiZL":{"a":1},"phantomL":true}}',
      // A filter type on a fixed-peaking band, which the write never sends.
      '{"ch1":{"eqBands":[{},{"type":2},{},{}]}}',
      '{"bus.mix1":{"eqBands":[{},{},{"type":0},{}]}}',
      // …and the documents nothing may be said about, so a checker that reported everything
      // would fail here rather than passing every row above.
      '{"ch1":{"gate":{"threshold":-20}}}',
      '{"ch1":{"eqBands":[]}}',
      '{"ch1":{"hpf":1,"extra":{"a":true}},"in.micline_1_2":{"gainL":12}}',
      '{"bus.fx1":{"fxEffect":{"type":0,"params":{"revxLpf":40}}}}',
    ];

    let removals = 0;
    for (const np of DOCS) {
      const text =
        `{"format":"urx-router-plan","version":${PLAN_VERSION},"modelId":"URX44V",` +
        `"positions":{},"connections":[],"nodeParams":${np}}`;
      const loaded = deserializeDocument(text).plan;
      applyParamRange(
        loaded,
        prp(loaded).filter((p) => p.action === "drop"),
      );
      const app = removed(JSON.parse(text).nodeParams, loaded.nodeParams, "", []).sort();
      removals += app.length;

      const file = join(dir, "plan.json");
      writeFileSync(file, text);
      const r = runTool("validate", file);
      expect(r.status, r.stdout).toBe(0);
      const tool = r.stderr
        .split(/\r?\n/)
        .map(removalPath)
        .filter((p) => p !== null)
        .sort();
      expect(tool, `the removals of ${np}`).toEqual(app);
    }
    // The positive control: a corpus in which the app removed nothing would satisfy every
    // comparison above by matching two empty lists.
    expect(removals, "the corpus reaches documents the app rewrites").toBeGreaterThan(0);
  });

  // The engine map's selector and key normalisation, as a decision table rather than as rows
  // chosen by hand — every selector class against every key class, which is what turned up the
  // four the Python was approximating: a non-integer selector truncated into a real family, a
  // full-width digit read as a slot number (`str.isdigit()` is true of it and the app's own
  // /^\d+$/ is not), and two keys normalising onto ONE destination, where the set of surviving
  // keys says the destination is there while one of the two values is gone.
  //
  // That last one is why the comparison below tells a RE-KEY from a COLLISION: a bare key
  // counts as re-keyed only when its destination was absent from the document and the loaded
  // map holds the source's own value there. A destination the document already wrote is a
  // collision, and the bare value is what the app drops.
  it("agrees with the app about every selector class against every key class", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { paramRangeProblems: prp, applyParamRange } = await import("../src/core/plan-validate.ts");

    const removedEngine = (wroteMap, gotMap, path, out) => {
      const got = gotMap && typeof gotMap === "object" ? gotMap : {};
      for (const [k, v] of Object.entries(wroteMap)) {
        if (Object.prototype.hasOwnProperty.call(got, k)) continue;
        const dest = Object.keys(got).find((q) => {
          const i = q.lastIndexOf(":");
          return i > 0 && q.slice(i + 1) === String(Number(k)) && /^[0-9]+$/.test(k);
        });
        const reKeyed = dest !== undefined && !Object.prototype.hasOwnProperty.call(wroteMap, dest) && got[dest] === v;
        if (!reKeyed) out.push(`${path}.${k}`);
      }
      return out;
    };
    const removedIn = (wrote, got, path, out) => {
      if (wrote === null || typeof wrote !== "object" || Array.isArray(wrote)) return out;
      for (const k of Object.keys(wrote)) {
        const here = path ? `${path}.${k}` : k;
        const has = got !== null && typeof got === "object" && Object.prototype.hasOwnProperty.call(got, k);
        if (!has) {
          out.push(here);
          continue;
        }
        if (k === "insertFxParams") removedEngine(wrote[k], got[k], here, out);
        else removedIn(wrote[k], got[k], here, out);
      }
      return out;
    };

    const SELECTORS = [
      ["none", ""],
      ["No Effect", '"insertFx":-1,'],
      ["a valid integer", '"insertFx":1793,'],
      ["an unknown integer", '"insertFx":9999,'],
      // …beside a value the catalogue DOES name, which is what a truncation lands on.
      ["a non-integer", '"insertFx":1793.5,'],
    ];
    const MAPS = [
      ["an ascii bare slot", '{"6":5}'],
      ["a leading-zero bare slot", '{"06":5}'],
      ["a qualified key", '{"compander:6":7}'],
      ["a non-ascii digit", '{"\uFF16":5}'],
      ["__proto__", '{"__proto__":5,"compander:6":7}'],
      ["a qualified key and the bare one it takes", '{"compander:6":7,"6":5}'],
      ["a qualified key and a leading-zero alias", '{"compander:6":7,"06":5}'],
      ["two bare aliases of one slot", '{"6":5,"06":9}'],
      // …written the other way round, which is the only shape that separates the document's
      // order from JavaScript's: a canonical index is walked before any string key however it
      // was written, so 5 is the value that reaches the family and 9 is the one dropped.
      ["two bare aliases, the leading zero written first", '{"06":9,"6":5}'],
      ["a bare slot beside a surviving qualified one", '{"compander:8":7,"6":5}'],
      ["a value that is not a scalar", '{"compander:6":{},"compander:8":7}'],
    ];

    let outcomes = { kept: 0, removed: 0 };
    for (const [sname, sel] of SELECTORS) {
      for (const [mname, map] of MAPS) {
        const np = `{"ch1":{${sel}"insertFxParams":${map}}}`;
        const text =
          `{"format":"urx-router-plan","version":${PLAN_VERSION},"modelId":"URX44V",` +
          `"positions":{},"connections":[],"nodeParams":${np}}`;
        const loaded = deserializeDocument(text).plan;
        applyParamRange(
          loaded,
          prp(loaded).filter((p) => p.action === "drop"),
        );
        const app = removedIn(JSON.parse(text).nodeParams, loaded.nodeParams, "", []).sort();
        if (app.length) outcomes.removed += 1;
        else outcomes.kept += 1;

        const file = join(dir, "plan.json");
        writeFileSync(file, text);
        const r = runTool("validate", file);
        expect(r.status, r.stdout).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map(removalPath)
          .filter((p) => p !== null)
          .sort();
        expect(tool, `${sname} / ${mname}`).toEqual(app);
      }
    }
    // Both outcomes are populations, so neither half of the table is answered by a run in
    // which the app always did the same thing.
    expect(outcomes.kept, "documents the app keeps whole").toBeGreaterThan(0);
    expect(outcomes.removed, "documents the app removes from").toBeGreaterThan(0);
  });

  // The record-shaped collections are built key by key too, and never take that key.
  it("names the collection entries the app never copies", () => {
    for (const [key, entry] of [
      ["nodeNames", '"__proto__":"x","ch1":"Vox"'],
      ["nodeColors", '"__proto__":"x","ch1":"#4a78c0"'],
      ["notes", '"__proto__":"x","ch1":"hi"'],
      ["positions", '"__proto__":{"x":1,"y":2},"ch1":{"x":1,"y":2}'],
    ]) {
      const text =
        `{"format":"urx-router-plan","version":${PLAN_VERSION},"modelId":"URX44V",` +
        `"connections":[],"nodeParams":{},"${key}":{${entry}}}`;
      const file = join(dir, "plan.json");
      writeFileSync(file, text);
      const r = runTool("validate", file);
      expect(r.status, r.stdout).toBe(0);
      expect(r.stderr, `${key} carries the key the app drops`).toContain(`${key}[__proto__]`);
      // …and the entry beside it, which the app keeps, is not reported.
      expect(r.stderr, `${key} keeps its real entry`).not.toContain(`${key}[ch1]`);
    }
  });

  // The one family whose write set MOVES with its own values: Pitch Fix stops sending the
  // Scale and the twelve-note mask while MIDI Control is on, because switching it on is what
  // clears them on the unit. So the same two documents are a contradiction with the control
  // off and one state with it on — which a checker holding a static slot list cannot tell
  // apart, and it refuses the second.
  it("follows Pitch Fix's MIDI Control, which moves what a write sends", () => {
    const SPACE_PITCH = SPACE["512"];
    expect(SPACE_PITCH?.driven, "the generated data carries the gate and what it drives").toBeDefined();
    const { gate, slots: drivenSlots } = SPACE_PITCH.driven;
    // The Scale and one note, which is what the unit takes over.
    const scale = drivenSlots[0];
    const note = drivenSlots[drivenSlots.length - 1];

    const ask = (ch1, ch2) => {
      const plan = {
        format: "urx-router-plan",
        version: 2,
        modelId: "URX44V",
        connections: [],
        nodeParams: { ch1, ch2 },
      };
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const r = runTool("validate", file);
      const loaded = deserialize(JSON.stringify(plan));
      expect(loaded).not.toBeNull();
      return {
        tool: r.status === 0,
        app: insertFxPairProblems(getModel("URX44V"), loaded).length === 0,
        stdout: r.stdout,
      };
    };
    const pitch = (on, extra) => ({ insertFx: 512, insertFxParams: { [`pitch:${gate}`]: on, ...extra } });

    for (const [what, slot] of [
      ["the Scale", scale],
      ["a note", note],
    ]) {
      // Control OFF: the write sends it, so two values are two states.
      const off = ask({ stereoLink: true, ...pitch(0, { [`pitch:${slot}`]: 0 }) }, pitch(0, { [`pitch:${slot}`]: 1 }));
      expect(off.app, `the app, ${what} with MIDI Control off`).toBe(false);
      expect(off.tool, `the tool, ${what} with MIDI Control off\n${off.stdout}`).toBe(false);

      // Control ON: the unit owns it, the write leaves it out, and the two are one state.
      const on = ask({ stereoLink: true, ...pitch(1, { [`pitch:${slot}`]: 0 }) }, pitch(1, { [`pitch:${slot}`]: 1 }));
      expect(on.app, `the app, ${what} with MIDI Control on`).toBe(true);
      expect(on.tool, `the tool, ${what} with MIDI Control on\n${on.stdout}`).toBe(true);
    }

    // The gate is read as the raw the WRITE sends at it, not for truth: a boolean is not sent
    // at all, so it gates nothing, the Scale comes back into the write, and the pair reads as
    // a contradiction. Read for truth — `True` in a language where `True == 1` — the Scale
    // would be left out of a write that never switched MIDI Control on.
    const truthy = ask(
      { stereoLink: true, ...pitch(true, { [`pitch:${scale}`]: 0 }) },
      pitch(true, { [`pitch:${scale}`]: 1 }),
    );
    expect(truthy.app, "the app, a boolean MIDI Control").toBe(false);
    expect(truthy.tool, `the tool, a boolean MIDI Control\n${truthy.stdout}`).toBe(false);

    // …a number the write sends as 0 gates nothing either, though it is truthy.
    const negative = ask(
      { stereoLink: true, ...pitch(-1, { [`pitch:${scale}`]: 0 }) },
      pitch(-1, { [`pitch:${scale}`]: 1 }),
    );
    expect(negative.app, "the app, a MIDI Control sent as 0").toBe(false);
    expect(negative.tool, `the tool, a MIDI Control sent as 0\n${negative.stdout}`).toBe(false);

    // …and a value past its own range is bounded to 1 on the way out, so both members SEND
    // the gate and the Scale is left out of both.
    const two = ask({ stereoLink: true, ...pitch(2, { [`pitch:${scale}`]: 0 }) }, pitch(2, { [`pitch:${scale}`]: 1 }));
    expect(two.app, "the app, a MIDI Control past its own range").toBe(true);
    expect(two.tool, `the tool, a MIDI Control past its own range\n${two.stdout}`).toBe(true);

    // A fraction is rounded on the way out, the gate's and a value's alike: 0.5 is sent as 1,
    // and two values the write rounds to one integer are one state.
    const half = ask(
      { stereoLink: true, ...pitch(0.5, { [`pitch:${scale}`]: 0 }) },
      pitch(0.5, { [`pitch:${scale}`]: 1 }),
    );
    expect(half.app, "the app, a MIDI Control rounded to 1").toBe(true);
    expect(half.tool, `the tool, a MIDI Control rounded to 1\n${half.stdout}`).toBe(true);
    const rounds = ask(
      { stereoLink: true, ...pitch(0, { [`pitch:${scale}`]: 0 }) },
      pitch(0, { [`pitch:${scale}`]: 0.4 }),
    );
    expect(rounds.app, "the app, two values sent as one integer").toBe(true);
    expect(rounds.tool, `the tool, two values sent as one integer\n${rounds.stdout}`).toBe(true);

    // The gate itself is still sent, so disagreeing about IT is a contradiction either way.
    const gates = ask({ stereoLink: true, ...pitch(1, {}) }, pitch(0, {}));
    expect(gates.app, "the app, the gate itself differing").toBe(false);
    expect(gates.tool, `the tool, the gate itself differing\n${gates.stdout}`).toBe(false);
  });

  it.each(PAIR_CORPUS)("agrees with the app about %s", (_name, ch1, ch2, ok) => {
    const plan = {
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1, ch2 },
    };
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const r = runTool("validate", file);
    const toolSaysOk = r.status === 0;
    // The app's own answer, over the document as the loader hands it on: deserialize applies
    // the same sanitiser the tool has to stand in for.
    const loaded = deserialize(JSON.stringify(plan));
    expect(loaded, "the document has to load at all for the comparison to mean anything").not.toBeNull();
    const appSaysOk = insertFxPairProblems(getModel("URX44V"), loaded).length === 0;

    expect(appSaysOk, `the app: ${_name}`).toBe(ok);
    expect(toolSaysOk, `the tool: ${_name}\n${r.stdout}`).toBe(ok);
  });

  // A USB output takes one source, or the two channels of a MONO IN pair as two wires in
  // either order, and nothing else — the app's load refuses every other set with the wires
  // into that output named. The tool has to refuse the same sets, with the same code on the
  // same wires. Every set of one or two of an output's sources in both orders, and every
  // three that hold a pair, on every model; four sets ride in one document, one per USB
  // output, since each output is judged on its own.
  it("agrees with the app about which wires a USB output takes", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { planProblems, isRefusal } = await import("../src/core/plan-validate.ts");
    const OUTS = ["out.usbmain_a", "out.usbmain_b", "out.usbmain_c", "out.usbsub"];
    let pairs = 0;
    let refusals = 0;
    for (const modelId of MODEL_IDS) {
      const model = getModel(modelId);
      const outs = OUTS.filter((o) => model.nodes.some((n) => n.id === o));
      const sources = model.rules.filter((r) => r.to === "out.usbmain_a:in").map((r) => r.from);
      const pairRefs = model.channelPairs.map(([a, b]) => [`${a}:out`, `${b}:out`]);
      const sets = [];
      for (let i = 0; i < sources.length; i++) {
        sets.push([sources[i]]);
        for (let j = i + 1; j < sources.length; j++) sets.push([sources[i], sources[j]], [sources[j], sources[i]]);
      }
      for (const [a, b] of pairRefs) for (const c of sources) if (c !== a && c !== b) sets.push([b, c, a]);
      for (let k = 0; k < sets.length; k += outs.length) {
        const batch = sets.slice(k, k + outs.length);
        const plan = {
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections: batch.flatMap((froms, i) => froms.map((from) => ({ from, to: `${outs[i]}:in`, kind: "patch" }))),
          nodeParams: {},
        };
        const loaded = deserializeDocument(JSON.stringify(plan)).plan;
        const app = planProblems(model, loaded)
          .filter(isRefusal)
          .map((p) => `[${p.reason}] ${p.from} -> ${p.to}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        const tool = r.stdout
          .split(/\r?\n/)
          .filter((l) => /^\[(noRule|singleInput|monoPairOnly|duplicate)\] /.test(l))
          .sort();
        expect(tool, `${modelId} ${JSON.stringify(batch)}\n${r.stdout}`).toEqual(app);
        expect(r.status !== 0, `${modelId} ${JSON.stringify(batch)}: the exit code says the same`).toBe(app.length > 0);
        refusals += app.length;
        // A pair counts once both sides kept it: no refusal names its output.
        pairs += batch.filter(
          (froms, i) =>
            froms.length === 2 &&
            pairRefs.some(([a, b]) => froms.includes(a) && froms.includes(b)) &&
            !app.some((l) => l.endsWith(`-> ${outs[i]}:in`)),
        ).length;
      }
    }
    // Both answers are real populations: pairs the two keep, and refusals the two share.
    expect(pairs).toBeGreaterThan(0);
    expect(refusals).toBeGreaterThan(0);
  });

  // A receiver that stores its L and R halves apart holds wires carrying `lanes` — a swap, two
  // sources, one half clear — and refuses lanes it or its sources cannot hold, and lanes that spell
  // an ordinary shape, with every wire into it named. A wire whose `lanes` is not an object naming
  // L and / or R is dropped like a mistyped param. The tool has to answer each document the way the
  // app's load does: the same refusals on the same wires, the same exit code, the same wires kept,
  // and a link that carries the lanes to the app. Every model, since which receivers take lanes and
  // which channels are mono is a model fact.
  it("agrees with the app about the lanes a receiver takes", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { planProblems, isRefusal } = await import("../src/core/plan-validate.ts");
    const w = (from, to, lanes, kind = "patch") => ({ from, to, kind, ...(lanes === undefined ? {} : { lanes }) });
    const corpus = [
      ["a swap at MAIN", [w("bus.stereo:out", "out.main:in", { L: "R", R: "L" })]],
      ["STEREO's L on both halves", [w("bus.stereo:out", "out.main:in", { L: "L", R: "L" })]],
      ["one half clear", [w("bus.mix1:out", "out.line:in", { R: "R" })]],
      ["one source in order as lanes", [w("bus.stereo:out", "out.main:in", { L: "L", R: "R" })]],
      ["a bus's M", [w("bus.stereo:out", "out.main:in", { L: "M" })]],
      [
        "a channel and a bus's R side at a USB output",
        [w("ch1:out", "out.usbmain_a:in", { L: "M" }), w("bus.mix1:out", "out.usbmain_a:in", { R: "R" })],
      ],
      ["a mono channel's L side", [w("ch1:out", "out.usbmain_a:in", { L: "L" })]],
      ["a stereo channel swapped", [w("ch_5_6:out", "out.usbmain_b:in", { L: "R", R: "L" })]],
      [
        "a MONO IN pair the wrong way round",
        [w("ch2:out", "out.usbmain_c:in", { L: "M" }), w("ch1:out", "out.usbmain_c:in", { R: "M" })],
      ],
      [
        "a MONO IN pair in order as lanes",
        [w("ch1:out", "out.usbsub:in", { L: "M" }), w("ch2:out", "out.usbsub:in", { R: "M" })],
      ],
      [
        "a wire beside lanes carrying none",
        [w("bus.stereo:out", "out.main:in", { L: "R" }), w("bus.mix1:out", "out.main:in")],
      ],
      [
        "one half fed twice",
        [w("bus.stereo:out", "out.main:in", { L: "R" }), w("bus.mix1:out", "out.main:in", { L: "L" })],
      ],
      ["lanes on a channel's input source", [w("in.aux:out", "ch1:in", { L: "L", R: "R" }, "source")]],
      ["lanes on a ducker key", [w("bus.stereo:out", "out.ducker1:in", { L: "R" }, "key")]],
      ["lanes on a send", [w("bus.fx1:out", "bus.mix1:in", { L: "L" }, "send")]],
      ["MONITOR swapped", [w("bus.mix2:out", "bus.mon1:in", { L: "R", R: "L" }, "source")]],
      ["STREAMING on MIX 1's L", [w("bus.mix1:out", "bus.stream:in", { L: "L", R: "L" }, "source")]],
      [
        "a record pair on two sources",
        [
          w("bus.stereo:out", "out.sdrec.t1:in", { L: "L" }, "record"),
          w("bus.mix1:out", "out.sdrec.t1:in", { R: "R" }, "record"),
        ],
      ],
      ["a record pair's M", [w("ch1:out", "out.sdrec.t2:in", { L: "M" }, "record")]],
      [
        "a MONO IN pair the wrong way round at a record pair, a lane from each channel",
        [w("ch2:out", "out.sdrec.t1:in", { L: "M" }, "record"), w("ch1:out", "out.sdrec.t1:in", { R: "M" }, "record")],
      ],
      [
        "a MONO IN pair in order at a record pair as lanes",
        [w("ch1:out", "out.sdrec.t1:in", { L: "M" }, "record"), w("ch2:out", "out.sdrec.t1:in", { R: "M" }, "record")],
      ],
      [
        "one mono channel on both tracks of a record pair",
        [w("ch1:out", "out.sdrec.t1:in", { L: "M", R: "M" }, "record")],
      ],
      ["a mono channel's side at a record pair", [w("ch1:out", "out.sdrec.t1:in", { L: "R", R: "L" }, "record")]],
      ["a pair's second channel's side at a record pair", [w("ch2:out", "out.sdrec.t1:in", { L: "L" }, "record")]],
      ["a pair's second channel as a plain record wire", [w("ch2:out", "out.sdrec.t1:in", undefined, "record")]],
      [
        "a pair's second channel's lane written under another kind",
        [
          w("ch4:out", "out.sdrec.t3:in", { R: "M" }, "patch"),
          w("bus.mix2:out", "out.sdrec.t3:in", { L: "L" }, "record"),
        ],
      ],
      [
        "a channel with no rule on MAIN, beside a bus",
        [w("ch1:out", "out.main:in", { L: "M" }), w("bus.mix1:out", "out.main:in", { R: "R" })],
      ],
      ["a channel with no rule on MAIN, in order", [w("ch1:out", "out.main:in", { L: "M", R: "M" })]],
      ["lanes that are not an object", [w("bus.stereo:out", "out.main:in", "LR")]],
      ["lanes naming no half", [w("bus.stereo:out", "out.main:in", {})]],
      ["lanes naming a part no source has", [w("bus.stereo:out", "out.main:in", { L: "X" })]],
      ["lanes naming a third half", [w("bus.stereo:out", "out.main:in", { C: "L" })]],
      ["lanes that are null", [w("bus.stereo:out", "out.main:in", null)]],
    ];
    let kept = 0;
    let refused = 0;
    for (const modelId of MODEL_IDS) {
      const model = getModel(modelId);
      for (const [name, connections] of corpus) {
        const plan = { format: "urx-router-plan", version: PLAN_VERSION, modelId, positions: {}, connections };
        const text = JSON.stringify(plan);
        const loaded = deserializeDocument(text).plan;
        const app = planProblems(model, loaded)
          .filter(isRefusal)
          .map((p) => `[${p.reason}] ${p.from} -> ${p.to}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, text);
        const r = runTool("validate", file);
        const tool = r.stdout
          .split(/\r?\n/)
          .filter((l) => /^\[(noRule|singleInput|monoPairOnly|duplicate|laneShape)\] /.test(l))
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stdout}`).toEqual(app);
        expect(r.status !== 0, `${modelId} ${name}: the exit code says the same`).toBe(app.length > 0);
        // The wires the app drops on read are the ones the tool says it drops.
        const dropped = r.stderr.split(/\r?\n/).filter((l) => l.includes("the app drops this wire on load")).length;
        expect(dropped, `${modelId} ${name}\n${r.stderr}`).toBe(connections.length - loaded.connections.length);
        if (app.length > 0) {
          refused++;
          continue;
        }
        kept++;
        const linked = runTool("url", file);
        expect(linked.status, linked.stderr).toBe(0);
        const decoded = await decodePlanParam(new URL(linked.stdout.trim()).searchParams.get("plan"));
        expect(
          deserializeDocument(decoded).plan.connections.map((c) => c.lanes),
          `${modelId} ${name}: the link carries the lanes`,
        ).toEqual(loaded.connections.map((c) => c.lanes));
      }
    }
    // Both answers are real populations.
    expect(kept).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });

  // STREAMING's list on the unit has no None, so the app's load gives a document that names no
  // STREAMING source the STEREO a new plan carries. The tool has to name the same wire for the
  // same documents: a wire the loader keeps counts whatever kind it is written under, a wire
  // it drops does not, and a scene-scoped document is asked the way the app answers it with
  // no plan of the same model open — in the same words as any other document. Every model,
  // since the receiver is a model fact.
  it("agrees with the app about which documents the load gives a STREAMING source", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { requiredSourceProblems } = await import("../src/core/plan-validate.ts");
    const into = (from, kind = "source", extra = {}) => [{ from, to: "bus.stream:in", kind, ...extra }];
    const corpus = [
      ["no wires", { connections: [] }],
      ["no connections key", {}],
      ["connections that are not an array", { connections: "x" }],
      ["STEREO", { connections: into("bus.stereo:out") }],
      ["MIX 1", { connections: into("bus.mix1:out") }],
      ["MIX 2", { connections: into("bus.mix2:out") }],
      ["MIX 1 written as a send", { connections: into("bus.mix1:out", "send") }],
      [
        "a STREAMING wire the loader drops for its params",
        { connections: into("bus.mix1:out", "source", { params: "x" }) },
      ],
      [
        "a STREAMING wire whose params are null, which the loader drops too",
        { connections: into("bus.mix1:out", "source", { params: null }) },
      ],
      ["a STREAMING wire the loader drops for its kind", { connections: into("bus.mix1:out", "bogus") }],
      ["a wire into MONITOR 1 only", { connections: [{ from: "bus.mix1:out", to: "bus.mon1:in", kind: "source" }] }],
      ["a scene-scoped document", { scope: "scene", connections: [] }],
    ];
    const added = { yes: 0, no: 0 };
    /** The warning line each document drew, by its corpus name, for the first model. */
    const lineOf = new Map();
    for (const modelId of MODEL_IDS) {
      for (const [name, body] of corpus) {
        const plan = {
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          nodeParams: {},
          ...body,
        };
        const loaded = deserializeDocument(JSON.stringify(plan)).plan;
        const app = requiredSourceProblems(getModel(modelId), loaded)
          .map((p) => `${p.from} -> ${p.to}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) => /^WARNING: connection (\S+ -> \S+): the app adds this wire on load/.exec(l)?.[1])
          .filter((l) => l !== undefined)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        added[app.length > 0 ? "yes" : "no"]++;
        if (modelId === MODEL_IDS[0]) {
          lineOf.set(
            name,
            r.stderr.split(/\r?\n/).find((l) => l.includes("the app adds this wire on load")),
          );
        }
      }
    }
    // One warning for every document the load completes: a scene-scoped one reads word for word
    // as a full one does.
    expect(lineOf.get("no wires"), "the premise: the full document drew the warning").toBeDefined();
    expect(lineOf.get("a scene-scoped document")).toBe(lineOf.get("no wires"));
    // Both answers are real populations: documents the load completes and documents it leaves.
    expect(added.yes).toBeGreaterThan(0);
    expect(added.no).toBeGreaterThan(0);
  });

  // A name is cut to the unit's screen and loses its trailing padding, and neither a name nor a
  // note keeps a code point XML refuses; the load rewrites both and says so. The texts the app
  // rewrites are compared with the ones the tool names: a control character in a name and in a
  // note, a long name, trailing padding, a cut that lands on a space, and a name nothing is left
  // of — beside a leading space, a tab in a note, and plain text, which nothing may be said about.
  it("agrees with the app about the names and notes the load rewrites", async () => {
    const { planProblems } = await import("../src/core/plan-validate.ts");
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const corpus = [
      ["a control character in a name", { ch1: "Vo\u0001x" }, {}],
      ["a control character in a note", {}, { ch1: "Vocal mic\u0007 check" }],
      ["U+FFFE in a note", {}, { ch2: "a\ufffeb" }],
      ["a long name", { ch1: "Long name past eight" }, {}],
      ["trailing padding", { ch1: "Kick  " }, {}],
      ["a cut onto a space", { ch1: "1234567  9" }, {}],
      ["a name nothing is left of", { ch1: "\u0001\u0002" }, {}],
      // …and the texts nothing may be said about.
      ["a leading space", { ch_5_6: " 5/ 6" }, {}],
      ["a tab in a note", {}, { ch1: "a\tb" }],
      ["plain text", { ch1: "Vox" }, { ch1: "hello" }],
    ];
    const seen = { yes: 0, no: 0 };
    for (const [name, nodeNames, notes] of corpus) {
      const plan = {
        format: "urx-router-plan",
        version: PLAN_VERSION,
        modelId: "URX44V",
        connections: [],
        nodeNames,
        notes,
      };
      const read = deserializeDocument(JSON.stringify(plan)).plan;
      const app = planProblems(getModel("URX44V"), read)
        .filter((p) => p.reason === "documentText")
        .map((p) => `${p.field}[${p.node}]`)
        .sort();
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const r = runTool("validate", file);
      expect(r.status, `${name}\n${r.stdout}`).toBe(0);
      const tool = [
        ...new Set(
          r.stderr
            .split(/\r?\n/)
            .map((l) => /^WARNING: ((?:nodeNames|notes)\[[^\]]+\]): the app (?:removes|cuts|strips)/.exec(l)?.[1])
            .filter((k) => k !== undefined),
        ),
      ].sort();
      expect(tool, `${name}\n${r.stderr}`).toEqual(app);
      seen[app.length > 0 ? "yes" : "no"]++;
    }
    expect(seen.yes).toBeGreaterThan(0);
    expect(seen.no).toBeGreaterThan(0);
  });

  // Three rewrites belong to the document rather than to a node's own values: a rate the unit does
  // not run at loads as the default, a recorder Track Count above the ceiling at the rate the plan
  // loads at is lowered, and a version-1 document's FX parameters move from their old shared names
  // (and are then bounded like any other). Each document is asked whether the app's load leaves the
  // field as written, and whether the tool says anything about it — the two answers must agree,
  // with a control beside each case that the app keeps.
  it("agrees with the app about the rate, the Track Count and a version-1 document's FX keys", async () => {
    const revxLpf = fxParams(0).find((d) => d.key === "revxLpf");
    const base = { format: "urx-router-plan", modelId: "URX44V", connections: [] };
    const sdrec = (count) => ({ "out.sdrec": { sdRecTrackCount: count } });
    const fx1 = (params, type = 0) => ({ "bus.fx1": { fxEffect: { type, params } } });
    const corpus = [
      ["a rate in kHz", { ...base, version: PLAN_VERSION, sampleRate: 96 }, (p) => p.sampleRate, (d) => d.sampleRate],
      [
        "a rate the unit runs at",
        { ...base, version: PLAN_VERSION, sampleRate: 96000 },
        (p) => p.sampleRate,
        (d) => d.sampleRate,
      ],
      [
        "a rate written as text",
        { ...base, version: PLAN_VERSION, sampleRate: "96000" },
        (p) => p.sampleRate,
        () => "96000",
      ],
      ...[
        [192000, 16],
        [96000, 16],
        [48000, 16],
        [96000, 8],
      ].map(([rate, count]) => [
        `${count} tracks at ${rate}`,
        { ...base, version: PLAN_VERSION, sampleRate: rate, nodeParams: sdrec(count) },
        (p) => p.nodeParams["out.sdrec"]?.sdRecTrackCount,
        (d) => d.nodeParams["out.sdrec"].sdRecTrackCount,
      ]),
      [
        "a version-1 lpf in the window",
        { ...base, version: 1, nodeParams: fx1({ lpf: revxLpf.rawMax }) },
        (p) => JSON.stringify(p.nodeParams["bus.fx1"].fxEffect.params),
        (d) => JSON.stringify(d.nodeParams["bus.fx1"].fxEffect.params),
      ],
      [
        "a version-1 lpf below the window",
        { ...base, version: 1, nodeParams: fx1({ lpf: revxLpf.rawMin - 1 }) },
        (p) => JSON.stringify(p.nodeParams["bus.fx1"].fxEffect.params),
        (d) => JSON.stringify(d.nodeParams["bus.fx1"].fxEffect.params),
      ],
      [
        "a version-1 Ping Pong delay",
        { ...base, version: 1, nodeParams: { "bus.fx2": { fxEffect: { type: 1025, params: { delay: 100 } } } } },
        (p) => JSON.stringify(p.nodeParams["bus.fx2"].fxEffect.params),
        (d) => JSON.stringify(d.nodeParams["bus.fx2"].fxEffect.params),
      ],
      [
        "the same keys at the current version",
        { ...base, version: PLAN_VERSION, nodeParams: fx1({ revxLpf: revxLpf.rawMax }) },
        (p) => JSON.stringify(p.nodeParams["bus.fx1"].fxEffect.params),
        (d) => JSON.stringify(d.nodeParams["bus.fx1"].fxEffect.params),
      ],
    ];
    const seen = { rewritten: 0, kept: 0 };
    for (const [name, plan, loadedOf, writtenOf] of corpus) {
      const loaded = await appLoad(plan, false);
      const rewritten = String(loadedOf(loaded)) !== String(writtenOf(plan));
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const r = runTool("validate", file);
      expect(r.status, `${name}\n${r.stdout}`).toBe(0);
      const said = r.stderr
        .split(/\r?\n/)
        .some(
          (l) =>
            l.startsWith("WARNING: sampleRate:") ||
            l.startsWith("WARNING: node param out.sdrec.sdRecTrackCount:") ||
            /^WARNING: node param bus\.fx[12]\.fxEffect\.params\./.test(l),
        );
      expect(said, `${name}\n${r.stderr}`).toBe(rewritten);
      seen[rewritten ? "rewritten" : "kept"]++;
    }
    expect(seen.rewritten).toBeGreaterThan(0);
    expect(seen.kept).toBeGreaterThan(0);
  });

  // The trailing whitespace the load strips is the JavaScript set, not Python's: a byte-order mark
  // goes, while the information separators and NEL stay. For each name the tool warns about some
  // rewrite exactly when the app's loaded name differs from the one written.
  it("warns about a name's rewrite exactly when the app's loaded name differs", async () => {
    const { planProblems, prepareLoadedPlan } = await import("../src/core/plan-validate.ts");
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const names = ["Vox\ufeff", "Gtr\u001f", "Bas\u0085", "Key\u3000", "Kick ", "Vox"];
    const outcome = { differs: 0, same: 0 };
    for (const written of names) {
      const plan = {
        format: "urx-router-plan",
        version: PLAN_VERSION,
        modelId: "URX44V",
        connections: [],
        nodeNames: { ch1: written },
      };
      const read = deserializeDocument(JSON.stringify(plan)).plan;
      prepareLoadedPlan(getModel("URX44V"), read, planProblems(getModel("URX44V"), read));
      const differs = read.nodeNames.ch1 !== written;
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const r = runTool("validate", file);
      expect(r.status, r.stdout).toBe(0);
      const warned = r.stderr.split(/\r?\n/).some((l) => l.startsWith("WARNING: nodeNames[ch1]: the app "));
      expect(warned, JSON.stringify(written)).toBe(differs);
      outcome[differs ? "differs" : "same"]++;
    }
    expect(outcome.differs).toBeGreaterThan(0);
    expect(outcome.same).toBeGreaterThan(0);
  });

  // A colour is one of the unit's palette entries or its Off, and the load drops any other; a
  // colourable node left without one is given its factory colour, which the write sends. The nodes
  // whose colour the app drops, and the ones it colours, are compared with the tool's two lists:
  // no colours at all, an off-palette hex, a url(), a short hex, a value that is not a string,
  // Off, and a palette hex in another case — beside a document colouring every node.
  it("agrees with the app about the colours the load drops and supplies", async () => {
    const { nodeColorContestKey } = await import("../src/core/plan-history.ts");
    const { defaultPlan } = await import("../src/models/initial-state.ts");
    const seen = { dropped: 0, filled: 0, none: 0 };
    for (const modelId of MODEL_IDS) {
      const every = defaultPlan(modelId).nodeColors;
      const corpus = [
        ["no colours at all", undefined],
        ["an off-palette hex", { ...every, ch1: "#ff0000" }],
        ["a url()", { ...every, ch1: "url(https://example.invalid/x)" }],
        ["a short hex", { ...every, ch1: "#ff0" }],
        ["a value that is not a string", { ...every, ch1: 5 }],
        ["Off", { ...every, ch1: "off" }],
        ["a palette hex in another case", { ...every, ch1: every.ch1.toUpperCase() }],
        ["every node coloured", every],
      ];
      for (const [name, nodeColors] of corpus) {
        const plan = {
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections: [],
          nodeParams: {},
          ...(nodeColors === undefined ? {} : { nodeColors }),
        };
        const loaded = await appLoad(plan, true);
        const { planProblems } = await import("../src/core/plan-validate.ts");
        const { deserializeDocument } = await import("../src/core/plan.ts");
        const read = deserializeDocument(JSON.stringify(plan)).plan;
        const appDropped = planProblems(getModel(modelId), read)
          .filter((p) => p.reason === "nodeColor")
          .map((p) => p.node)
          .sort();
        const appFilled = [...loaded.paramSource]
          .filter(([key, from]) => from === "default" && key.startsWith(nodeColorContestKey("")))
          .map(([key]) => key)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const lines = r.stderr.split(/\r?\n/);
        const toolDropped = lines
          .map((l) => /^WARNING: nodeColors\[(\S+)\]: the app drops this colour on load/.exec(l)?.[1])
          .filter((id) => id !== undefined)
          .sort();
        const toolFilled = lines
          .map((l) =>
            /^WARNING: nodeColors: the app gives the colourable nodes .* on load, and the write sends them \((.*)\)$/.exec(
              l,
            ),
          )
          .filter((m) => m !== null)
          .flatMap((m) => m[1].split(", ").map((id) => nodeColorContestKey(id)))
          .sort();
        expect(toolDropped, `${modelId} ${name}\n${r.stderr}`).toEqual(appDropped);
        expect(toolFilled, `${modelId} ${name}\n${r.stderr}`).toEqual(appFilled);
        if (appDropped.length) seen.dropped++;
        if (appFilled.length) seen.filled++;
        if (!appDropped.length && !appFilled.length) seen.none++;
      }
    }
    // Each answer is a real population.
    expect(seen.dropped).toBeGreaterThan(0);
    expect(seen.filled).toBeGreaterThan(0);
    expect(seen.none).toBeGreaterThan(0);
  });

  // The load gives every nameable node a document leaves unnamed its factory name, which the write
  // sends. The nodes the app names are compared with the ones the tool says it names: no names at
  // all, some, an empty entry, a blank one, one past the field width whose cut is blank, and a name
  // that is not a string — beside a document naming every node. Every model, since which nodes
  // carry a name is a model fact.
  it("agrees with the app about the names the load supplies", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { nodeNameContestKey } = await import("../src/core/plan-history.ts");
    const { defaultPlan } = await import("../src/models/initial-state.ts");
    const supplied = { yes: 0, no: 0 };
    for (const modelId of MODEL_IDS) {
      const every = defaultPlan(modelId).nodeNames;
      const corpus = [
        ["no names at all", undefined],
        ["some names", { ch1: "Vox", ch2: "Gtr" }],
        ["an empty entry", { ...every, ch1: "" }],
        ["a blank entry", { ...every, ch1: "   " }],
        ["a blank cut", { ...every, ch1: "        x" }],
        ["a name that is not a string", { ...every, ch1: 5 }],
        ["every node named", every],
      ];
      for (const [name, nodeNames] of corpus) {
        const plan = {
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections: [],
          nodeParams: {},
          ...(nodeNames === undefined ? {} : { nodeNames }),
        };
        expect(deserializeDocument(JSON.stringify(plan)).plan.modelId).toBe(modelId);
        const loaded = await appLoad(plan, true);
        const app = [...loaded.paramSource]
          .filter(([key, from]) => from === "default" && key.startsWith(nodeNameContestKey("")))
          .map(([key]) => key)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) =>
            /^WARNING: nodeNames: the app gives the nodes this plan leaves unnamed their factory names on load, and the write sends them \((.*)\)$/.exec(
              l,
            ),
          )
          .filter((m) => m !== null)
          .flatMap((m) => m[1].split(", ").map((id) => nodeNameContestKey(id)))
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        supplied[app.length > 0 ? "yes" : "no"]++;
      }
    }
    // Both answers are real populations: documents the load names, and documents it leaves.
    expect(supplied.yes).toBeGreaterThan(0);
    expect(supplied.no).toBeGreaterThan(0);
  });

  // The load gives a selected insert effect every engine slot the document leaves out, at the
  // type's own default, and the write sends them. The keys the app adds are compared with the ones
  // the tool says it fills: an effect with no engine values, with some, with a bare slot number,
  // on an output bus and on a channel — beside the documents nothing may be said about: every slot
  // written, No Effect, an effect off the node's own menu, and a stereo channel, which has no
  // insert effect at all.
  it("agrees with the app about the insert-FX engine slots the load fills", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { nodeParamContestPath } = await import("../src/core/plan-history.ts");
    const full = Object.fromEntries(SPACE["1793"].slots.map((x) => [`compander:${x.slot}`, x.def]));
    const corpus = [
      ["a compander with no engine values", { ch1: { insertFx: 1793 } }],
      ["a compander with one", { ch1: { insertFx: 1794, insertFxParams: { "compander:6": -900 } } }],
      ["a bare slot number", { ch3: { insertFx: 1793, insertFxParams: { 7: 500 } } }],
      ["Pitch Fix", { ch2: { insertFx: 512 } }],
      ["a guitar amp", { ch1: { insertFx: 256 } }],
      ["the multi-band compressor on STEREO", { "bus.stereo": { insertFx: 1792 } }],
      // …and the documents nothing may be said about.
      ["every slot written", { ch1: { insertFx: 1793, insertFxParams: full } }],
      ["No Effect", { ch1: { insertFx: -1 } }],
      ["an effect off the channel's menu", { ch1: { insertFx: 1792 } }],
      ["an off-menu value", { ch1: { insertFx: 4242 } }],
      ["a stereo channel", { ch_5_6: { insertFx: 1793 } }],
    ];
    const filled = { yes: 0, no: 0 };
    for (const [name, nodeParams] of corpus) {
      const plan = {
        format: "urx-router-plan",
        version: PLAN_VERSION,
        modelId: "URX44V",
        positions: {},
        connections: [],
        nodeParams,
      };
      const loaded = await appLoad(plan, true);
      const app = [...loaded.paramSource]
        .filter(([key, from]) => from === "default" && key.includes(`${"\u0000"}insertFxParams${"\u0000"}`))
        .map(([key]) => key)
        .sort();
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(plan));
      const r = runTool("validate", file);
      expect(r.status, `${name}\n${r.stdout}`).toBe(0);
      const tool = r.stderr
        .split(/\r?\n/)
        .map((l) =>
          /^WARNING: node (\S+): the app fills insertFxParams (.*) with the selected effect's own defaults/.exec(l),
        )
        .filter((m) => m !== null)
        .flatMap((m) => m[2].split(", ").map((key) => nodeParamContestPath(m[1], `insertFxParams.${key}`)))
        .sort();
      expect(tool, `${name}\n${r.stderr}`).toEqual(app);
      filled[app.length > 0 ? "yes" : "no"]++;
    }
    // Both answers are real populations: documents the load completes, and documents it leaves.
    expect(filled.yes).toBeGreaterThan(0);
    expect(filled.no).toBeGreaterThan(0);
  });

  // A fixed send the document lists without a level goes out at unity, and the app's load writes
  // that level into the plan. The sends whose level the load SUPPLIES are compared with the ones
  // the tool says it sets: a send carrying only a pan, only a tap, or no params at all, into a MIX
  // and into an FX bus, and one written under the wrong kind, which the load restates — beside the
  // documents nothing may be said about: a send carrying a level, a main path into STEREO (the
  // channel's fader, read at unity without one), the TO ST switch, a source wire, and the wires the
  // loader drops. Every model, since the rule table is a model fact.
  it("agrees with the app about the send levels the load supplies", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const send = (from, to, extra = {}) => ({ from, to, kind: "send", ...extra });
    const corpus = [
      ["a send with a pan only", [send("ch1:out", "bus.mix1:in", { params: { pan: -20 } })]],
      ["a send with a tap only", [send("ch1:out", "bus.mix2:in", { params: { tap: "pre" } })]],
      ["a send with no params", [send("ch1:out", "bus.fx1:in")]],
      ["a send written as a source", [{ from: "ch1:out", to: "bus.mix1:in", kind: "source" }]],
      // …and the documents nothing may be said about.
      ["a send with a level", [send("ch1:out", "bus.mix1:in", { params: { level: -96.5 } })]],
      ["a main path with no level", [send("ch1:out", "bus.stereo:in", { params: { pan: 10 } })]],
      ["the TO ST switch", [{ from: "bus.mix1:out", to: "bus.stereo:in", kind: "sendSwitch" }]],
      ["a source wire", [{ from: "bus.stereo:out", to: "bus.stream:in", kind: "source" }]],
      ["a send the loader drops for its params", [send("ch1:out", "bus.mix1:in", { params: "x" })]],
      ["a send whose level is null", [send("ch1:out", "bus.mix1:in", { params: { level: null } })]],
      ["a send whose level is text", [send("ch1:out", "bus.mix1:in", { params: { level: "0" } })]],
    ];
    const supplied = { yes: 0, no: 0 };
    for (const modelId of MODEL_IDS) {
      for (const [name, connections] of corpus) {
        const plan = { format: "urx-router-plan", version: PLAN_VERSION, modelId, positions: {}, connections };
        const before = deserializeDocument(JSON.stringify(plan)).plan.connections;
        const loaded = await appLoad(plan, false);
        const app = loaded.connections
          .filter((c) => {
            const was = before.find((b) => b.from === c.from && b.to === c.to);
            return was !== undefined && was.params?.level === undefined && c.params?.level !== undefined;
          })
          .map((c) => `${c.from} -> ${c.to} = ${c.params.level}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) => /^WARNING: connection (\S+ -> \S+): the app sets this send's level to (\S+) on load/.exec(l))
          .filter((m) => m !== null)
          .map((m) => `${m[1]} = ${m[2]}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        supplied[app.length > 0 ? "yes" : "no"]++;
      }
    }
    // Both answers are real populations: documents whose send levels the load supplies, and
    // documents it leaves as written.
    expect(supplied.yes).toBeGreaterThan(0);
    expect(supplied.no).toBeGreaterThan(0);
  });

  // A STEREO-linked pair holds one set of values, and the app's load copies the primary's onto a
  // secondary that disagrees. The pairs the app copies, and what it names, are compared with the
  // ones the tool says it copies: a pair split on a dynamics group and the HPF, a document naming
  // only the primary, a link written as a number, a value of the wrong kind, a pair of sends in PAN
  // mode and in BAL, an ON one member omits — beside the documents nothing may be said about: an
  // agreeing pair, an unlinked one, one differing only in each member's own input stage or in an
  // insert effect stored but not sent, and a scalar where a group belongs, which the fill replaces.
  // Every model, since the pairs are a model fact.
  it("agrees with the app about the linked pairs the load aligns", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { planProblems } = await import("../src/core/plan-validate.ts");
    const send = (from, to, params) => ({
      from: `${from}:out`,
      to: `${to}:in`,
      kind: "send",
      ...(params ? { params } : {}),
    });
    const corpus = [
      [
        "a pair split on the gate and the HPF",
        {
          ch1: { stereoLink: true, panBal: PAN_BAL_PAN, gate: { threshold: -50 }, hpfFreq: 100 },
          ch2: { gate: { threshold: -30 }, hpfFreq: 60 },
        },
      ],
      [
        "a document naming only the primary",
        { ch1: { stereoLink: true, panBal: PAN_BAL_BAL, gateOn: true, gate: { threshold: -40 } } },
      ],
      ["a link written as a number", { ch1: { stereoLink: 1, hpfFreq: 100 } }],
      ["a value of the wrong kind on the secondary", { ch1: { stereoLink: true }, ch2: { hpfFreq: true } }],
      [
        "a pair of sends in PAN mode",
        { ch1: { stereoLink: true, panBal: PAN_BAL_PAN } },
        [
          send("ch1", "bus.mix1", { level: -10 }),
          send("ch1", "bus.stereo", { pan: -63 }),
          send("ch2", "bus.stereo", { pan: 63 }),
        ],
      ],
      [
        "a pair of mains in BAL",
        { ch1: { stereoLink: true, panBal: PAN_BAL_BAL } },
        [send("ch1", "bus.stereo", { pan: -25 }), send("ch2", "bus.stereo", { pan: 40 })],
      ],
      [
        "an ON the primary omits",
        { ch1: { stereoLink: true } },
        [send("ch2", "bus.mix2", { level: -96.5, on: false })],
      ],
      // …and the documents nothing may be said about.
      ["an agreeing pair", { ch1: { stereoLink: true, hpfFreq: 100 }, ch2: { hpfFreq: 100 } }],
      ["an unlinked pair", { ch1: { hpfFreq: 100 }, ch2: { hpfFreq: 60 } }],
      ["a link written off", { ch1: { stereoLink: false, hpfFreq: 100 } }],
      [
        "a pair apart in its input stages",
        { ch1: { stereoLink: true }, "in.micline_1_2": { gainL: 10, phantomL: true, gainR: 30 } },
      ],
      [
        "an insert effect stored but not sent",
        {
          ch1: { stereoLink: true, insertFx: INSERT_FX_NONE },
          ch2: { insertFx: INSERT_FX_NONE, insertFxParams: { stray: 5 } },
        },
      ],
      ["a scalar where a group belongs", { ch1: { stereoLink: true }, ch2: { gate: 5 } }],
      [
        "mains apart in PAN mode",
        { ch1: { stereoLink: true, panBal: PAN_BAL_PAN } },
        [send("ch1", "bus.stereo", { pan: -63 }), send("ch2", "bus.stereo", { pan: 63 })],
      ],
    ];
    const aligned = { yes: 0, no: 0 };
    for (const modelId of MODEL_IDS) {
      for (const [name, nodeParams, connections = []] of corpus) {
        const plan = {
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections,
          nodeParams,
        };
        const loaded = deserializeDocument(JSON.stringify(plan)).plan;
        const app = planProblems(getModel(modelId), loaded)
          .filter((p) => p.reason === "linkedPair")
          .map(
            (p) =>
              `${p.nodes[1]} <- ${p.nodes[0]}: ${[...p.keys, ...p.sends.map((to) => `send -> ${to}`)].sort().join(", ")}`,
          )
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) => /^WARNING: node (\S+): the app copies (\S+)'s values onto it on load \((.*)\) — /.exec(l))
          .filter((m) => m !== null)
          .map((m) => `${m[1]} <- ${m[2]}: ${m[3].split(", ").sort().join(", ")}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        aligned[app.length > 0 ? "yes" : "no"]++;
      }
    }
    // Both answers are real populations: documents whose pairs the load aligns, and documents it
    // leaves as written.
    expect(aligned.yes).toBeGreaterThan(0);
    expect(aligned.no).toBeGreaterThan(0);
  });

  // While a MIX bus's Pan Link is on, the unit holds every send pan into it at its source's own
  // pan / balance, and the app's load sets the document's there. The sends whose pan the load
  // CHANGES — or adds, where the document omits the send — are compared with the ones the tool
  // says it sets, value included, so neither half can be read off the other's problem list: a
  // mono, a stereo and an FX source, a STEREO-linked pair in PAN and in BAL — one in BAL whose two
  // balances disagree, which the linked-pair copy settles first — a FIXED MIX with the
  // link on, a pan, a send or a main path the document omits, and a link written as a number,
  // which the load converts to on before it asks, beside the documents nothing may be said
  // about — an unlinked MIX, a link written off, one written as 0, and sends already at their
  // sources' pans. Every model, since the rule table is a model fact.
  it("agrees with the app about the send pans a Pan Link sets on load", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const conn = (from, to, pan) => ({ from, to, kind: "send", ...(pan === undefined ? {} : { params: { pan } }) });
    const main = (src, pan) => conn(`${src}:out`, "bus.stereo:in", pan);
    const send = (src, bus, pan) => conn(`${src}:out`, `${bus}:in`, pan);
    const linked = (bus = "bus.mix1", extra = {}) => ({ [bus]: { panLink: true, ...extra } });
    const pair = (panBal) => ({ ch1: { stereoLink: true, panBal } });
    const corpus = [
      ["a mono channel", [main("ch1", -20), send("ch1", "bus.mix1", 40)], linked()],
      ["a stereo channel", [main("ch_5_6", 25), send("ch_5_6", "bus.mix1", -10)], linked()],
      ["an FX channel", [main("bus.fx1", -30), send("bus.fx1", "bus.mix2", 0)], linked("bus.mix2")],
      [
        "a STEREO-linked pair in PAN",
        [main("ch1", -63), main("ch2", 63), send("ch1", "bus.mix1", 0), send("ch2", "bus.mix1", 0)],
        { ...pair(PAN_BAL_PAN), ...linked() },
      ],
      [
        "a STEREO-linked pair in BAL",
        [main("ch1", -25), main("ch2", -25), send("ch1", "bus.mix1", -40), send("ch2", "bus.mix1", -40)],
        { ...pair(PAN_BAL_BAL), ...linked() },
      ],
      [
        "a STEREO-linked pair in BAL whose mains disagree",
        [main("ch1", -25), main("ch2", 40), send("ch1", "bus.mix1", 10), send("ch2", "bus.mix1", 10)],
        { ...pair(PAN_BAL_BAL), ...linked() },
      ],
      [
        "a FIXED MIX with Pan Link on",
        [main("ch1", 15), send("ch1", "bus.mix1", -5)],
        linked("bus.mix1", { busType: BUS_TYPE_FIXED }),
      ],
      ["a send the document omits", [main("ch1", 30)], linked()],
      ["a send with no pan", [main("ch1", 30), send("ch1", "bus.mix1")], linked()],
      ["a main path with no pan", [main("ch1"), send("ch1", "bus.mix1", 20)], linked()],
      ["a main path the document omits", [send("ch1", "bus.mix1", 20)], linked()],
      [
        "a Pan Link written as a number",
        [main("ch1", -20), send("ch1", "bus.mix1", 40)],
        { "bus.mix1": { panLink: 1 } },
      ],
      // …and the documents nothing may be said about.
      ["sends already at their sources' pans", [main("ch1", -20), send("ch1", "bus.mix1", -20)], linked()],
      ["an unlinked MIX", [main("ch1", -20), send("ch1", "bus.mix1", 40)], {}],
      ["a Pan Link written off", [main("ch1", -20), send("ch1", "bus.mix1", 40)], { "bus.mix1": { panLink: false } }],
      ["a Pan Link written as 0", [main("ch1", -20), send("ch1", "bus.mix1", 40)], { "bus.mix1": { panLink: 0 } }],
      ["a linked MIX 1 beside an unlinked MIX 2", [main("ch1", -20), send("ch1", "bus.mix2", 40)], linked()],
    ];
    const MIX_INS = ["bus.mix1:in", "bus.mix2:in"];
    const set = { yes: 0, no: 0 };
    for (const modelId of MODEL_IDS) {
      for (const [name, connections, nodeParams] of corpus) {
        const plan = {
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections,
          nodeParams,
        };
        const before = deserializeDocument(JSON.stringify(plan)).plan.connections;
        const loaded = await appLoad(plan, false);
        const app = loaded.connections
          .filter((c) => MIX_INS.includes(c.to))
          .filter((c) => {
            const was = before.find((b) => b.from === c.from && b.to === c.to);
            return !was || was.params?.pan !== c.params?.pan;
          })
          .map((c) => `${c.from} -> ${c.to} = ${c.params?.pan}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) => /^WARNING: connection (\S+ -> \S+): the app sets this send's pan to (\S+) on load/.exec(l))
          .filter((m) => m !== null)
          .map((m) => `${m[1]} = ${m[2]}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        set[app.length > 0 ? "yes" : "no"]++;
      }
    }
    // Both answers are real populations: documents whose send pans the load sets, and documents
    // it leaves as written.
    expect(set.yes).toBeGreaterThan(0);
    expect(set.no).toBeGreaterThan(0);
  });

  // Switching a COMP's 1-knob on sets its attack, release and Auto Makeup on the unit, and the
  // app's load sets a document's to those values wherever its 1-knob is on. The keys the load
  // CHANGES are read off the app twice — the document loaded as written, and loaded again with
  // every 1-knob off, which the repair leaves alone — so the app's answer is what the knob alone
  // moved, value included, and is compared with the keys the tool says it sets: keys the document
  // writes, keys it leaves to the factory fill, a value of the wrong kind, a knob and an Auto
  // Makeup written as numbers, a bank whose type is written as a boolean, and a STEREO-linked
  // secondary the pair copy fills, beside the documents nothing may be said about — the knob
  // off, the knob's values already there, and an SSMCS bank. Every model.
  it("agrees with the app about the COMP values a 1-knob that is on sets on load", async () => {
    const HELD = ["attack", "release", "autoMakeup"];
    const comp = (values, extra = {}) => ({ ...extra, comp: values });
    const corpus = [
      ["values the document writes", { ch1: comp({ oneKnob: true, attack: 10.12, release: 100.1, autoMakeup: true }) }],
      ["values left to the fill", { ch1: comp({ oneKnob: true }) }],
      ["a value of the wrong kind", { ch1: comp({ oneKnob: true, attack: "fast", release: 295.5 }) }],
      ["a knob written as a number", { ch1: comp({ oneKnob: 1, attack: 10.12 }) }],
      [
        "an Auto Makeup written as a number",
        { ch1: comp({ oneKnob: true, attack: 24.87, release: 295.5, autoMakeup: 1 }) },
      ],
      ["a bank type written as a boolean", { ch1: comp({ oneKnob: true, attack: 10.12 }, { compEqType: true }) }],
      ["a STEREO-linked pair", { ch1: comp({ oneKnob: true, attack: 10.12 }, { stereoLink: true }) }],
      // …and the documents nothing may be said about.
      ["the knob off", { ch1: comp({ oneKnob: false, attack: 10.12, autoMakeup: true }) }],
      [
        "the knob's values already there",
        { ch1: comp({ oneKnob: true, attack: 24.87, release: 295.5, autoMakeup: false }) },
      ],
      ["an SSMCS bank", { ch1: comp({ oneKnob: true, attack: 10.12 }, { compEqType: 1 }) }],
    ];
    const knobOff = (nodeParams) =>
      Object.fromEntries(
        Object.entries(nodeParams).map(([id, np]) => [
          id,
          np.comp ? { ...np, comp: { ...np.comp, oneKnob: false } } : np,
        ]),
      );
    const set = { yes: 0, no: 0 };
    for (const modelId of MODEL_IDS) {
      for (const [name, nodeParams] of corpus) {
        const doc = (params) => ({
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections: [],
          nodeParams: params,
        });
        const plan = doc(nodeParams);
        const on = await appLoad(plan, true);
        const off = await appLoad(doc(knobOff(nodeParams)), true);
        const app = [];
        for (const [id, np] of Object.entries(on.nodeParams))
          for (const key of HELD)
            if (np.comp && np.comp[key] !== off.nodeParams[id]?.comp?.[key])
              app.push(`${id}.${key} = ${JSON.stringify(np.comp[key])}`);
        app.sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) => /^WARNING: node param (\S+)\.comp\.(\S+): the app sets this to (\S+) on load/.exec(l))
          .filter((m) => m !== null)
          .map((m) => `${m[1]}.${m[2]} = ${m[3]}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        set[app.length > 0 ? "yes" : "no"]++;
      }
    }
    // Both answers are real populations: documents whose COMP the load sets, and documents it
    // leaves as written.
    expect(set.yes).toBeGreaterThan(0);
    expect(set.no).toBeGreaterThan(0);
  });

  // Switching an M.B.Comp's 1-knob on sets each band's Attack and Bypass, the Release, both
  // crossovers and the Out Gain to the type's own values, and the app's load sets a document's to
  // them wherever the knob is on. The app's answer is read the way the COMP case reads it — the
  // document loaded as written against the same document with the knob off — and compared with
  // the slots the tool says it sets: values the document writes, a bare slot, a value outside its
  // window (bounded first, then set), a knob written as a fraction that rounds on, beside the
  // documents nothing may be said about — the knob off, a knob written as a boolean, the type's own
  // values already there, another effect, and the selector on a channel, whose menu does not
  // offer it. Every model.
  it("agrees with the app about the M.B.Comp values a 1-knob that is on sets on load", async () => {
    const FIXED = [8, 12, 13, 17, 18, 22, 23, 24, 25, 26];
    const mbc = (params, node = "bus.stereo", insertFx = 1792) => ({
      [node]: { insertFx, insertFxOn: true, insertFxParams: params },
    });
    const corpus = [
      ["values the document writes", mbc({ "mbc:6": 1, "mbc:8": 5, "mbc:17": 1, "mbc:26": 59 })],
      ["a bare slot", mbc({ "mbc:6": 1, 25: 3 })],
      ["a value outside its window", mbc({ "mbc:6": 1, "mbc:26": 100 })],
      ["a knob written as a fraction that rounds on", mbc({ "mbc:6": 0.6, "mbc:24": 100 })],
      // …and the documents nothing may be said about.
      ["the knob off", mbc({ "mbc:6": 0, "mbc:26": 59 })],
      ["a knob written as a boolean", mbc({ "mbc:6": true, "mbc:26": 59 })],
      ["the type's own values already there", mbc({ "mbc:6": 1, "mbc:8": 17, "mbc:26": 68.2 })],
      ["another effect", mbc({ "mbc:6": 1, "mbc:26": 59 }, "bus.stereo", 1793)],
      ["the selector on a channel", mbc({ "mbc:6": 1, "mbc:26": 59 }, "ch1")],
    ];
    const knobOff = (nodeParams) =>
      Object.fromEntries(
        Object.entries(nodeParams).map(([id, np]) => [
          id,
          {
            ...np,
            insertFxParams: {
              ...Object.fromEntries(Object.entries(np.insertFxParams).filter(([k]) => k !== "6")),
              "mbc:6": 0,
            },
          },
        ]),
      );
    const set = { yes: 0, no: 0 };
    for (const modelId of MODEL_IDS) {
      for (const [name, nodeParams] of corpus) {
        const doc = (params) => ({
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections: [],
          nodeParams: params,
        });
        const plan = doc(nodeParams);
        const on = await appLoad(plan, true);
        const off = await appLoad(doc(knobOff(nodeParams)), true);
        const app = [];
        for (const [id, np] of Object.entries(on.nodeParams)) {
          const a = np.insertFxParams ?? {};
          const b = off.nodeParams[id]?.insertFxParams ?? {};
          for (const slot of FIXED)
            if (a[`mbc:${slot}`] !== b[`mbc:${slot}`]) app.push(`${id}.mbc:${slot} = ${a[`mbc:${slot}`]}`);
        }
        app.sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) =>
            /^WARNING: node param (\S+)\.insertFxParams\.(mbc:\d+): the app sets this to (\S+) on load/.exec(l),
          )
          .filter((m) => m !== null)
          .map((m) => `${m[1]}.${m[2]} = ${m[3]}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        set[app.length > 0 ? "yes" : "no"]++;
      }
    }
    // Both answers are real populations: documents whose M.B.Comp the load sets, and documents it
    // leaves as written.
    expect(set.yes).toBeGreaterThan(0);
    expect(set.no).toBeGreaterThan(0);
  });

  // An on/off written as a number is converted on load to on, or to off for 0, wherever the
  // model's factory values hold an on/off. The leaves the conversion CHANGES from a number to a
  // boolean are compared with the ones the tool says it converts, value included: every on/off
  // leaf of every node on every model written as a number, beside the documents nothing may be
  // said about — the factory document itself, a number where the factory holds no on/off, a
  // number at an on/off the factory does not carry on that node, and one inside an array the
  // sanitiser drops whole.
  it("agrees with the app about the on/off values it converts on load", async () => {
    const { deserializeDocument, serialize } = await import("../src/core/plan.ts");
    const { booleanParamProblems, applyBooleanParams } = await import("../src/core/plan-validate.ts");
    const { defaultPlan } = await import("../src/models/initial-state.ts");
    const NUMBERS = [1, 0, 2, -1, 0.5];
    /** Every on/off leaf of `value` set to the next of NUMBERS, in place. */
    const numbered = (value, n = { i: 0 }) => {
      if (Array.isArray(value))
        value.forEach((v, i) => (typeof v === "boolean" ? (value[i] = NUMBERS[n.i++ % 5]) : numbered(v, n)));
      else if (value && typeof value === "object")
        for (const [k, v] of Object.entries(value))
          if (typeof v === "boolean") value[k] = NUMBERS[n.i++ % 5];
          else numbered(v, n);
      return value;
    };
    const converted = { on: 0, off: 0, none: 0 };
    for (const modelId of MODEL_IDS) {
      const factory = JSON.parse(serialize(defaultPlan(modelId)));
      const corpus = [
        ["every on/off leaf written as a number", numbered(structuredClone(factory.nodeParams))],
        ["the factory document", structuredClone(factory.nodeParams)],
        [
          "a number where the factory holds no on/off",
          { ...factory.nodeParams, ch1: { ...factory.nodeParams.ch1, gain: 1 } },
        ],
        [
          "an on/off the factory does not carry on that node",
          { ...factory.nodeParams, ch2: { ...factory.nodeParams.ch2, stereoLink: 1 } },
        ],
        [
          "an on/off inside an array the sanitiser drops",
          { ...factory.nodeParams, ch1: { ...factory.nodeParams.ch1, eqBands: [{ on: 1 }, 5] } },
        ],
      ];
      for (const [name, nodeParams] of corpus) {
        const plan = { ...factory, nodeParams };
        const read = deserializeDocument(JSON.stringify(plan)).plan;
        const before = leavesOf(read.nodeParams);
        applyBooleanParams(read, booleanParamProblems(getModel(modelId), read));
        const app = [...leavesOf(read.nodeParams)]
          .filter(([k, v]) => typeof v === "boolean" && typeof before.get(k) === "number")
          .map(([k, v]) => `${k} = ${v}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) =>
            /^WARNING: node param (\S+): the app converts this value on load — .* converted to (on|off)$/.exec(l),
          )
          .filter((m) => m !== null)
          .map((m) => `${m[1].replace(/\[(\d+)\]/g, ".$1")} = ${m[2] === "on"}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        if (app.length === 0) converted.none++;
        for (const line of app) converted[line.endsWith("true") ? "on" : "off"]++;
      }
    }
    // Every answer is a real population: leaves converted to on, leaves converted to off, and
    // documents the load leaves alone.
    expect(converted.on).toBeGreaterThan(0);
    expect(converted.off).toBeGreaterThan(0);
    expect(converted.none).toBeGreaterThan(0);
  });

  // `True == 1` in Python, and the app's own comparison is `===` — so a boolean comp/EQ type
  // falls back to the COMP-first order and sends no SSMCS at all.
  it("does not read a boolean as the SSMCS comp/EQ order", () => {
    const doc = (v) => ({
      format: "urx-router-plan",
      version: 2,
      modelId: "URX44V",
      connections: [],
      nodeParams: { ch1: { compEqType: v } },
    });
    expect(toolWarnings(dir, doc(true))).not.toContain("carry no usable ssmcs");
    expect(toolWarnings(dir, doc(1)), "the control: the real value is warned about").toContain("carry no usable ssmcs");
  });

  // Every leaf the write bounds is bounded on load to the value the write sends, through the
  // rule the emit uses. The values the load MOVES — path and value — are compared with the ones
  // the tool says it bounds: every bounded leaf of every node on every model pushed past each end
  // of its rule and between two of its settings, and the insert-FX engine keys under a selected
  // family, a bare slot the load re-keys and a family the key names itself, beside the factory
  // document nothing may be said about.
  it("agrees with the app about the node-param values it bounds on load", async () => {
    const { deserializeDocument, serialize } = await import("../src/core/plan.ts");
    const { planProblems } = await import("../src/core/plan-validate.ts");
    const { defaultPlan, factoryNodeParams } = await import("../src/models/initial-state.ts");
    const { nodeLeafRules } = await import("../src/core/control/translate.ts");
    const set = (np, path, v) => {
      const keys = path.replace(/\[(\d+)\]/g, ".$1").split(".");
      let holder = np;
      for (const k of keys.slice(0, -1)) holder = holder[k] ??= {};
      holder[keys[keys.length - 1]] = v;
    };
    let bounded = 0;
    for (const modelId of MODEL_IDS) {
      const factory = JSON.parse(serialize(defaultPlan(modelId)));
      // The leaves come from the app's own table rather than from models.json, so a rule the
      // export leaves out is a leaf the tool is asked about and cannot answer.
      const model = getModel(modelId);
      const rules = Object.fromEntries(
        model.nodes.map((n) => [
          n.id,
          Object.fromEntries(nodeLeafRules(model, n.id, factoryNodeParams(modelId, n.id))),
        ]),
      );
      const moved = (pick) => {
        const np = structuredClone(factory.nodeParams);
        for (const [node, leaves] of Object.entries(rules))
          for (const [path, rule] of Object.entries(leaves)) {
            const v = pick(rule);
            if (v !== undefined) set((np[node] ??= {}), path, v);
          }
        return np;
      };
      const engine = {
        ...structuredClone(factory.nodeParams),
        ch1: {
          ...factory.nodeParams.ch1,
          insertFx: 1793,
          insertFxParams: { 6: 5, "compander:7": 99999, "pitch:16": -3 },
        },
        "bus.stereo": { ...factory.nodeParams["bus.stereo"], insertFx: 1792, insertFxParams: { 25: 99 } },
      };
      const corpus = [
        [
          "every bounded leaf above its rule",
          moved((r) => (r.unsent ? undefined : r.menu ? Math.max(...r.menu) + 1 : r.max + 1.25)),
        ],
        [
          "every bounded leaf below its rule",
          moved((r) => (r.unsent ? undefined : r.menu ? Math.min(...r.menu) - 1 : r.min - 1.25)),
        ],
        [
          "every menu, integer, gridded or stepped leaf between two settings",
          moved((r) =>
            r.menu ? r.menu[0] + 0.5 : r.integer || r.steps || r.grid ? (r.min + r.max) / 2 + 0.3 : undefined,
          ),
        ],
        ["insert-FX engine keys", engine],
        ["the factory document", structuredClone(factory.nodeParams)],
      ];
      for (const [name, nodeParams] of corpus) {
        const plan = { ...factory, nodeParams };
        const read = deserializeDocument(JSON.stringify(plan)).plan;
        const app = planProblems(getModel(modelId), read)
          .filter((p) => p.reason === "paramRange" && p.action === "bound" && p.where === "node")
          .map((p) => `${p.node}.${p.key} = ${Number(p.bound)}`)
          .sort();
        const file = join(dir, "plan.json");
        writeFileSync(file, JSON.stringify(plan));
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        const tool = r.stderr
          .split(/\r?\n/)
          .map((l) => /^WARNING: node param (\S+): the app bounds this value on load — .* is bounded to (\S+)$/.exec(l))
          .filter((m) => m !== null)
          .map((m) => `${m[1].replace(/\[(\d+)\]/g, ".$1")} = ${Number(m[2])}`)
          .sort();
        expect(tool, `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        bounded += app.length;
        if (name === "the factory document") expect(app, modelId).toEqual([]);
      }
    }
    expect(bounded, "the corpus reaches documents the load bounds").toBeGreaterThan(0);
  });

  // The input stage leaves the channels at the load: a channel's key goes to the jack or the
  // source its index addressed, whatever the document wires the channel to, and a key that
  // addresses nothing on the model is dropped. The tool has to name the same moves and drops,
  // in the same order, as the app's own record of them (`inputStageRewrites`).
  it("agrees with the app about the input stage the load moves off the channels", () => {
    const rewritesOf = (stderr) =>
      stderr.split(/\r?\n/).flatMap((l) => {
        const move = /^WARNING: node param (\S+): the app moves this value to (\S+) on load/.exec(l);
        if (move) return [{ from: move[1], to: move[2], action: "move" }];
        const drop = /^WARNING: node param (\S+): the app drops this value on load/.exec(l);
        return drop && /\.(gain|phantom|clipSafe|hiZ)[LR]?$|\.dGain$/.test(drop[1])
          ? [{ from: drop[1], action: "drop" }]
          : [];
      });
    let moves = 0;
    let drops = 0;
    for (const modelId of MODEL_IDS) {
      const m = getModel(modelId);
      const channels = m.nodes.filter((n) => n.kind === "channel").map((n) => n.id);
      const every = Object.fromEntries(
        channels.map((id) => [id, { gain: 7, phantom: true, clipSafe: false, hiZ: true }]),
      );
      const DOCS = [
        ["every channel's four keys", every, []],
        // By address, not by the wire: CH 1 wired to MIC/LINE 3/4 still wrote jack 1.
        ...(m.nodes.some((n) => n.id === "in.micline_3_4")
          ? [
              [
                "a channel wired to another jack",
                { ch1: { gain: 12 } },
                [{ from: "in.micline_3_4:out", to: "ch1:in", kind: "source" }],
              ],
            ]
          : []),
        ["the jack's own value beside the channel's", { ch1: { gain: 12 }, "in.micline_1_2": { gainL: 30 } }, []],
        [
          "keys that address nothing",
          {
            "in.micline_1_2": { hiZL: true, gainR: 3 },
            "in.aux": { gainL: 3, dGain: 2 },
            "bus.mix1": { dGain: 3, gain: 1 },
          },
          [],
        ],
      ];
      for (const [name, nodeParams, connections] of DOCS) {
        const text = JSON.stringify({
          format: "urx-router-plan",
          version: PLAN_VERSION,
          modelId,
          positions: {},
          connections,
          nodeParams,
        });
        const app = deserializeDocument(text).inputStageRewrites;
        const file = join(dir, "plan.json");
        writeFileSync(file, text);
        const r = runTool("validate", file);
        expect(r.status, `${modelId} ${name}\n${r.stdout}`).toBe(0);
        expect(rewritesOf(r.stderr), `${modelId} ${name}\n${r.stderr}`).toEqual(app);
        moves += app.filter((x) => x.action === "move").length;
        drops += app.filter((x) => x.action === "drop").length;
      }
    }
    // The positive control: both kinds of rewrite are a real population in the corpus.
    expect(moves, "the corpus reaches moves").toBeGreaterThan(0);
    expect(drops, "the corpus reaches drops").toBeGreaterThan(0);
  });

  // A jack carrying HI-Z with HI-Z on opens with +48V off and A.Gain no higher than +40 dB.
  // The leaves the app's repair CHANGES are compared with the paths the tool says it bounds,
  // with the documents the repair must leave alone beside them.
  it("agrees with the app about +48V and A.Gain under HI-Z", async () => {
    const { deserializeDocument } = await import("../src/core/plan.ts");
    const { paramRangeProblems: prp, applyParamRange } = await import("../src/core/plan-validate.ts");
    const DOCS = [
      '{"in.micline_3_4":{"hiZL":true,"phantomL":true,"gainL":60}}',
      '{"in.micline_3_4":{"hiZR":1,"phantomR":1,"gainR":41}}',
      '{"in.micline_3_4":{"hiZL":true,"phantomL":false,"gainL":70,"hiZR":true,"phantomR":true}}',
      // …and a gain past its own range, with HI-Z off, on a jack's A.Gain and a source's D.Gain,
      // beside the oscillator level.
      '{"in.micline_1_2":{"gainL":-12,"gainR":71},"in.aux":{"dGain":30},"bus.osc":{"osc":{"level":5}}}',
      // …and PAN/BAL, which an unlinked pair holds at PAN; the secondary's is never sent.
      '{"ch1":{"stereoLink":false,"panBal":1}}',
      '{"ch1":{"stereoLink":true,"panBal":1},"ch2":{"panBal":1}}',
      // …and a Rec Point stage the channel's own list does not offer, whose list a comp/EQ
      // order off its menu does not change.
      '{"ch_5_6":{"recPoint":0},"ch1":{"compEqType":1,"recPoint":2},"ch2":{"recPoint":2}}',
      '{"ch1":{"compEqType":5,"recPoint":2}}',
      // …and the documents nothing may be said about.
      '{"in.micline_3_4":{"hiZL":true,"gainL":40}}',
      '{"in.micline_3_4":{"hiZL":false,"phantomL":true,"gainL":70}}',
      '{"in.micline_1_2":{"phantomL":true,"gainL":70}}',
    ];
    let changed = 0;
    for (const np of DOCS) {
      const text =
        `{"format":"urx-router-plan","version":${PLAN_VERSION},"modelId":"URX44V",` +
        `"positions":{},"connections":[],"nodeParams":${np}}`;
      const loaded = deserializeDocument(text).plan;
      applyParamRange(loaded, prp(loaded));
      const after = leavesOf(loaded.nodeParams);
      const app = [...leavesOf(JSON.parse(text).nodeParams)]
        .filter(([k, v]) => after.get(k) !== v)
        .map(([k]) => k)
        .sort();
      changed += app.length;
      const file = join(dir, "plan.json");
      writeFileSync(file, text);
      const r = runTool("validate", file);
      expect(r.status, r.stdout).toBe(0);
      const tool = r.stderr
        .split(/\r?\n/)
        .map(warningPath)
        .filter((p) => p !== null)
        .sort();
      expect(tool, `the bounds of ${np}`).toEqual(app);
    }
    // The positive control: a corpus the repair changed nothing in matches two empty lists.
    expect(changed, "the corpus reaches documents the app repairs").toBeGreaterThan(0);
  });
});

// Two holders of one insert-FX engine with different layouts are refused by the app's load; the
// tool reads the same refusal off the bundled model data, so the two have to answer every document alike.
describe.skipIf(!python)("plan_tool.py agrees with the app about insert-FX layouts on one engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "urx-plan-tool-layout-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it.each([
    ["two guitar amp variants on two inputs", "URX22", { ch1: { insertFx: 256 }, ch2: { insertFx: 257 } }, false],
    ["one guitar amp variant on two inputs", "URX22", { ch1: { insertFx: 258 }, ch2: { insertFx: 258 } }, true],
    ["the two Companders on two inputs", "URX44V", { ch1: { insertFx: 1793 }, ch3: { insertFx: 1794 } }, true],
    ["Pitch Fix beside a guitar amp", "URX44V", { ch2: { insertFx: 512 }, ch4: { insertFx: 259 } }, true],
    [
      "an output Compander beside the Multi-band compressor",
      "URX44",
      {
        "bus.stereo": { insertFx: 1794 },
        "bus.mix1": { insertFx: 1792 },
      },
      false,
    ],
    [
      "an effect off a holder's menu, which the write sends as No Effect",
      "URX44V",
      {
        ch1: { insertFx: 256 },
        ch2: { insertFx: 1792 },
      },
      true,
    ],
    [
      "a linked pair holding one guitar amp, as one holder",
      "URX44V",
      {
        ch1: { stereoLink: true, insertFx: 256 },
        ch2: { insertFx: 256 },
        ch3: { insertFx: 256 },
      },
      true,
    ],
    [
      "a linked pair beside another variant on the same engine",
      "URX44V",
      {
        ch1: { stereoLink: true, insertFx: 256 },
        ch2: { insertFx: 256 },
        ch3: { insertFx: 257 },
      },
      false,
    ],
  ])("agrees about %s", (_name, modelId, nodeParams, ok) => {
    const plan = { format: "urx-router-plan", version: PLAN_VERSION, modelId, connections: [], nodeParams };
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const r = runTool("validate", file);
    const loaded = deserialize(JSON.stringify(plan));
    expect(loaded).not.toBeNull();
    expect(insertFxLayoutProblems(getModel(modelId), loaded).length === 0, `the app: ${_name}`).toBe(ok);
    expect(r.status === 0, `the tool: ${_name}\n${r.stdout}`).toBe(ok);
  });
});

// The standalone Python planner and the app admit the same decimal steps and load corrections.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { admitLeaf } from "../src/core/control/translate";
import { emptyPlan, serialize } from "../src/core/plan";
import { applyParamRange, paramRangeProblems } from "../src/core/plan-validate";
import { EQ_TYPE_GEQ } from "../src/core/geq";
import { atLeast, newestPython } from "./python.test-util.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const tool = join(root, ".claude/skills/urx-routing-planner/scripts/plan_tool.py");
const found = newestPython();
const python = atLeast(found, 3, 7) ? found.exe : null;

describe.skipIf(!python)("the Python planner's decimal rounding", () => {
  it("matches every distinct exported stop/grid rule at endpoints, midpoints and either side", () => {
    const run = spawnSync(
      python,
      [
        "-c",
        `
import json, sys
from fractions import Fraction
sys.path.insert(0, sys.argv[1])
import plan_tool
rules = {}
def visit(value):
    if isinstance(value, dict):
        if "steps" in value or "grid" in value:
            rules[json.dumps(value, sort_keys=True)] = value
        for child in value.values(): visit(child)
    elif isinstance(value, list):
        for child in value: visit(child)
for model in plan_tool.load_models().values(): visit(model["leafRules"])
cases = []
for rule in rules.values():
    stops = rule.get("steps")
    if stops is None:
        low, high, step = (Fraction(str(rule[key])) for key in ("min", "max", "grid"))
        stops = [float(low + i * step) for i in range(int((high - low) / step) + 1)]
    points = [float(stops[0]) - 1, float(stops[-1]) + 1]
    for left, right in zip(stops, stops[1:]):
        left, right = Fraction(str(left)), Fraction(str(right))
        middle = (left + right) / 2
        points.extend(float(x) for x in (left, middle-(right-left)/100, middle, middle+(right-left)/100, right))
    for value in points:
        exact = Fraction(str(value))
        expected = min(stops, key=lambda stop: abs(Fraction(str(stop)) - exact))
        cases.append([rule, value, expected, plan_tool.admit(rule, value)])
print(json.dumps(cases))
`,
        dirname(tool),
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    expect(run.status, run.stderr).toBe(0);
    const cases = JSON.parse(run.stdout);
    expect(cases.length).toBeGreaterThan(1000);
    for (const [rule, value, expected, actual] of cases) {
      expect(admitLeaf(rule, value), `app ${value}`).toBe(expected);
      expect(actual, `Python ${value}`).toBe(expected);
    }
  });

  it("reports the app's actual load corrections after rounding and the GEQ twelve-band limit", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams.ch1 = { gate: { attack: 0.1015 } };
    plan.nodeParams["bus.mix1"] = {
      eqType: EQ_TYPE_GEQ,
      geq: { link: 0, sides: [{ limit: 0, bands: [-0.25, ...Array(11).fill(2), 0.5].map((gain) => ({ gain })) }] },
    };
    const dir = mkdtempSync(join(tmpdir(), "urx-plan-rounding-"));
    try {
      const file = join(dir, "plan.json");
      writeFileSync(file, serialize(plan));
      const run = spawnSync(python, [tool, "validate", file], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      const reported = Object.fromEntries(
        [
          ...run.stderr.matchAll(
            /WARNING: node param (.+?): the app bounds this value on load[^\n]*?bounded to (-?\d+(?:\.\d+)?)/g,
          ),
        ].map((m) => [m[1], Number(m[2])]),
      );
      const problems = paramRangeProblems(plan);
      const expected = Object.fromEntries(
        problems
          .filter((p) => p.where === "node" && p.action === "bound")
          .map((p) => [`${p.node}.${p.key.replace(/\.(\d+)(?=\.|$)/g, "[$1]")}`, p.bound]),
      );
      expect(expected).toEqual({
        "ch1.gate.attack": 0.1,
        "bus.mix1.geq.sides[0].bands[0].gain": -0.5,
        "bus.mix1.geq.sides[0].bands[12].gain": 0,
      });
      expect(reported).toEqual(expected);
      applyParamRange(plan, problems);
      expect(plan.nodeParams.ch1.gate.attack).toBe(reported["ch1.gate.attack"]);
      expect(plan.nodeParams["bus.mix1"].geq.sides[0].bands.map((b) => b.gain)).toEqual([
        -0.5,
        ...Array(11).fill(2),
        0,
      ]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

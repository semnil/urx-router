// Drift guard for the urx-routing-planner skill's bundled routing data. The
// skill ships a standalone copy of scripts/models.json and references/model-*.md
// so it runs without this repo; if a device-model change lands without
// regenerating those, plans validate against stale rules. This test fails in CI
// the moment they diverge.
//
// To regenerate after an intentional model change:
//   UPDATE_SKILL=1 pnpm test skill-export
// then commit the updated skill files alongside the model change.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FX_CHANNEL_NODE_INDEX } from "../core/control/fx-effect";
import {
  decodeParameter,
  encodeParameter,
  insertEffectOf,
  insertParameterAt,
  plannedParameter,
  type InsertDomain,
} from "../core/control/effect-setting";
import { INSERT_FX_OPTIONS, OUTPUT_INSERT_FX_OPTIONS } from "../core/control/params";
import { MODEL_IDS, getModel } from "./index";
import { renderModelMarkdown, skillModelsJson } from "./skill-export";

const SKILL_DIR = resolve(__dirname, "../../.claude/skills/urx-routing-planner");
const MODELS_JSON = resolve(SKILL_DIR, "scripts/models.json");
const modelMd = (id: string): string => resolve(SKILL_DIR, `references/model-${id.toLowerCase()}.md`);

const UPDATE = process.env.UPDATE_SKILL === "1";

function check(path: string, expected: string, label: string): void {
  if (UPDATE) {
    writeFileSync(path, expected);
    return;
  }
  // LF line ends, whatever line ends the checkout wrote (`core.autocrlf` writes CRLF).
  const actual = readFileSync(path, "utf-8").replace(/\r\n/g, "\n");
  expect(actual, `${label} is stale — run \`UPDATE_SKILL=1 pnpm test skill-export\` and commit`).toBe(expected);
}

describe("urx-routing-planner skill data stays in sync with the device model", () => {
  it("scripts/models.json matches MODELS", () => {
    check(MODELS_JSON, skillModelsJson(), "scripts/models.json");
  });

  for (const id of MODEL_IDS) {
    it(`references/model-${id.toLowerCase()}.md matches ${id}`, () => {
      check(modelMd(id), renderModelMarkdown(getModel(id)), `references/model-${id.toLowerCase()}.md`);
    });
  }

  // The drift guard above compares the committed file against the generator, so what it
  // cannot see is the generator itself getting narrower and the file being regenerated in the
  // same change: both sides move together and the diff is clean. Every entry keyed by node is
  // exposed that way, so each is asked against the index it is derived FROM rather than
  // against a list written here, which would be the same copy twice.
  it("carries every FX channel, not a subset the generator happened to emit", () => {
    const models = JSON.parse(skillModelsJson());
    for (const id of MODEL_IDS) {
      expect(Object.keys(models[id].fxChannels).sort(), `${id} fxChannels`).toEqual(
        Object.keys(FX_CHANNEL_NODE_INDEX).sort(),
      );
      // …and each entry is populated, since a channel present with an empty menu answers no
      // question the validator asks it and would pass the key comparison above.
      for (const [nodeId, fx] of Object.entries(models[id].fxChannels)) {
        expect((fx as { types: number[] }).types.length, `${id} ${nodeId} types`).toBeGreaterThan(0);
        expect(Object.keys((fx as { params: object }).params).length, `${id} ${nodeId} params`).toBeGreaterThan(0);
      }
    }
  });

  // The reference marks a wire fixed either at its row (every source in it fixed) or at the
  // source itself, and an agent reads either as "seeded, cannot be removed". Each source the
  // rendered text calls fixed has to be a rule the model calls fixed, and the reverse.
  it("marks fixed exactly the wires whose rule is fixed", () => {
    for (const id of MODEL_IDS) {
      const model = getModel(id);
      const said = new Set<string>();
      for (const line of renderModelMarkdown(model).split("\n")) {
        const row = /^- \*\*-> `([^`]+)`\*\*( \*\(fixed\)\*)?: (.*)$/.exec(line);
        if (!row) continue;
        const sources = row[3].split(" — ")[0];
        for (const m of sources.matchAll(/`([^`]+)`( \*\(fixed\)\*)?/g)) {
          if (row[2] || m[2]) said.add(`${m[1]} -> ${row[1]}`);
        }
      }
      const fixed = model.rules.filter((r) => r.fixed).map((r) => `${r.from} -> ${r.to}`);
      expect([...said].sort(), id).toEqual([...new Set(fixed)].sort());
    }
  });

  // The drift guard above is a pure equality check, so the renderers must be
  // deterministic: rendering the same model twice (the same process, back to back)
  // has to yield byte-identical output. This catches a stray Set/Object iteration
  // order or Date/Math.random creeping into the export before it flaps CI.
  // The write step a slot carries is the control package's planning of its raw (`viaPackageRaw` in translate.ts): the
  // nearest multiple of `step`, a tie going to the lower one, and every other slot's raw as it is. Asked of the
  // package's own rules for every slot of every effect on both menus — one entry serves both — at the ends of the
  // range, a spread of it, and either side of each half step near the default.
  it("gives each Insert-FX slot the write step the control package plans its raw on", () => {
    type Slot = { slot: number; rawMin: number; rawMax: number; def: number; step?: number };
    const data = JSON.parse(skillModelsJson()) as Record<
      string,
      { insertFxParamSpace: Record<string, { slots: Slot[] }> }
    >;
    const written = (raw: number, s: Slot): number => {
      if (s.step === undefined) return raw;
      const steps = Math.floor(raw / s.step);
      return s.step * (steps + ((raw - steps * s.step) * 2 > s.step ? 1 : 0));
    };
    const samples = (s: Slot): number[] => {
      const step = s.step ?? 1;
      const spread = Array.from({ length: 41 }, (_, i) => Math.round(s.rawMin + ((s.rawMax - s.rawMin) * i) / 40));
      const near = [-1, 0, 1].flatMap((n) =>
        [0, step >> 1, (step >> 1) + 1, step - 1].map((d) => s.def + n * step + d),
      );
      return [s.rawMin, s.rawMax, ...spread, ...near].filter((raw) => raw >= s.rawMin && raw <= s.rawMax);
    };
    let stepped = 0;
    for (const id of MODEL_IDS) {
      const menus: [InsertDomain, readonly { value: number }[]][] = [
        ["input", INSERT_FX_OPTIONS],
        ["output", OUTPUT_INSERT_FX_OPTIONS],
      ];
      for (const [domain, menu] of menus)
        for (const option of menu) {
          const effect = insertEffectOf(domain, option.value);
          const space = data[id]!.insertFxParamSpace[String(option.value)];
          if (effect === undefined || effect === "none" || space === undefined) continue;
          for (const s of space.slots) {
            const at = insertParameterAt(domain, effect, s.slot);
            if (at === undefined) continue;
            if (s.step !== undefined) stepped++;
            const target = {
              id: domain === "input" ? "channel.insert-fx.parameter" : "bus.insert-fx.parameter",
              effect,
              parameter: at.parameter,
              ...(at.band === undefined ? {} : { band: at.band }),
            } as const;
            for (const raw of samples(s)) {
              const value = decodeParameter(target, raw);
              if (value === undefined) continue;
              expect(
                encodeParameter(target, plannedParameter(target, value)),
                `${id} ${effect} ${s.slot} raw ${raw}`,
              ).toBe(written(raw, s));
            }
          }
        }
    }
    // Not vacuous: the companders' slots carry steps.
    expect(stepped).toBeGreaterThan(0);
  });

  it("renders identical output on repeated calls (no nondeterminism)", () => {
    expect(skillModelsJson()).toBe(skillModelsJson());
    for (const id of MODEL_IDS) {
      expect(renderModelMarkdown(getModel(id))).toBe(renderModelMarkdown(getModel(id)));
    }
  });
});

// The input stage's targets agree with both tables they join while the router's copy still exists:
// the router's addresses (params.ts) and the control package's (its catalog).
import {
  HI_Z_JACKS as PACKAGE_HI_Z,
  INPUT_JACKS,
  INPUT_PARAMS,
  SOURCE_GAIN,
  SOURCE_TOKENS,
  type SourceToken,
} from "@urx/device-control/catalog";
import { describe, expect, it, vi } from "vitest";
import { MODELS } from "../../models";
import { holderOfJack, jackOf, sourceNodeOf, sourceTokenOf } from "./input-targets";
import { D_GAIN_SOURCES, HI_Z_JACKS, MIC_LINE_JACK_BASE } from "./params";

describe("input-stage targets", () => {
  it("name each MIC/LINE jack where the router addresses it, both ways", () => {
    for (const [nodeId, base] of Object.entries(MIC_LINE_JACK_BASE)) {
      for (const [side, offset] of [
        ["L", 0],
        ["R", 1],
      ] as const) {
        const jack = jackOf(nodeId, side);
        // The package addresses jack n at y = n - 1, the router at its base plus the side.
        expect(jack !== undefined && jack - 1, `${nodeId} ${side}`).toBe(base + offset);
        expect(holderOfJack(jack!)).toEqual({ nodeId, side });
      }
    }
    expect(jackOf("in.aux", "L")).toBeUndefined();
    expect(holderOfJack(5)).toBeUndefined();
  });

  it("give each model the jacks and HI-Z jacks the router builds", () => {
    for (const model of Object.values(MODELS)) {
      const jacks = model.nodes
        .filter((n) => n.id in MIC_LINE_JACK_BASE)
        .flatMap((n) => [jackOf(n.id, "L")!, jackOf(n.id, "R")!])
        .sort((a, b) => a - b);
      expect(jacks, model.id).toEqual([...INPUT_JACKS[model.id as keyof typeof INPUT_JACKS]]);
      expect(
        HI_Z_JACKS[model.id]!.map((y) => y + 1),
        model.id,
      ).toEqual([...PACKAGE_HI_Z[model.id as keyof typeof PACKAGE_HI_Z]]);
    }
    expect(INPUT_PARAMS).toMatchObject({ gain: 1, phantom: 0, hiZ: 6, clipSafe: 5 });
  });

  it("name each digital source where the router addresses its gain, both ways", () => {
    for (const [nodeId, address] of Object.entries(D_GAIN_SOURCES)) {
      const token = sourceTokenOf(nodeId);
      expect(token, nodeId).toBeDefined();
      expect(sourceNodeOf(token!)).toBe(nodeId);
      const pkg = SOURCE_GAIN[token!];
      expect(pkg.paramId, nodeId).toBe(address.id);
      // The router writes every instance it knows; the package reads the first of the same list.
      expect(pkg.instances[0], nodeId).toBe(address.instances[0]);
      expect([...pkg.instances], nodeId).toEqual(expect.arrayContaining([...address.instances]));
    }
    expect(
      Object.keys(D_GAIN_SOURCES)
        .map((id) => sourceTokenOf(id))
        .sort(),
    ).toEqual([...SOURCE_TOKENS].sort());
  });

  it("give each model the digital sources the router builds", () => {
    for (const model of Object.values(MODELS)) {
      const nodes = model.nodes.filter((n) => n.id in D_GAIN_SOURCES).map((n) => sourceTokenOf(n.id)!);
      const pkg = SOURCE_TOKENS.filter((t) => (SOURCE_GAIN[t].models as readonly string[]).includes(model.id));
      expect(nodes.sort(), model.id).toEqual([...pkg].sort());
    }
  });

  it("name no source node for a token no node stands for", () => {
    expect(() => sourceNodeOf("no-such-source" as SourceToken)).toThrow("no source node for no-such-source");
  });

  // A source whose write sequence the package has not evidenced (`writes` null) is addressed at the
  // one instance the package reads, not at every instance it knows.
  it("address a source with no evidenced write at the instance the package reads", async () => {
    vi.resetModules();
    vi.doMock("@urx/device-control/catalog", async (importOriginal) => {
      const real = await importOriginal<typeof import("@urx/device-control/catalog")>();
      return { ...real, SOURCE_GAIN: { ...real.SOURCE_GAIN, aux: { ...real.SOURCE_GAIN.aux, writes: null } } };
    });
    try {
      const { D_GAIN_SOURCES: unevidenced } = await import("./params");
      expect(SOURCE_GAIN.aux.instances.length, "the premise: AUX has more than one instance").toBeGreaterThan(1);
      expect(unevidenced[sourceNodeOf("aux")]?.instances).toEqual([SOURCE_GAIN.aux.instances[0]]);
    } finally {
      vi.doUnmock("@urx/device-control/catalog");
      vi.resetModules();
    }
  });
});

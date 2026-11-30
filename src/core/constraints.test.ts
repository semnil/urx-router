import { describe, it, expect } from "vitest";
import {
  insertFxCensus,
  rateConstraints,
  formatRate,
  SAMPLE_RATES,
  DEFAULT_SAMPLE_RATE,
  duckerBypassWarnings,
  channelDuckerOn,
  channelEqUnavailable,
  trackCountCeiling,
  trackCountDrop,
  insertFxAllRateLocked,
  insertFxFree,
  insertFxMenu,
  insertFxRateLock,
  insertFxSelectedEntry,
  canPatchFromMonitor,
  isMonitorBus,
  outputMono,
} from "./constraints";
import type { InsertFxMenuEntry } from "./constraints";
import { directOutTarget, isStereoLinkedPair } from "./routing";
import { emptyPlan } from "./plan";
import { getModel } from "../models";
import { ref } from "../models/types";
import {
  INSERT_FX_NONE,
  INSERT_FX_OPTIONS,
  OUTPUT_INSERT_FX_OPTIONS,
  PAN_BAL_BAL,
  PAN_BAL_PAN,
} from "./control/params";
import type { InsertFxOption, InsertFxSlot } from "./control/params";

describe("rateConstraints", () => {
  it("reports no warnings at or below 96 kHz", () => {
    for (const rate of [44100, 48000, 88200, 96000]) {
      const c = rateConstraints(getModel("URX44"), rate);
      expect(c.warnings).toEqual([]);
      expect(c.disabledNodes).toEqual([]);
    }
  });

  it("disables insert FX and the FX2 bus above 96 kHz", () => {
    const c = rateConstraints(getModel("URX44"), 192000);
    expect(c.warnings).toContain("insFx");
    expect(c.warnings).toContain("fx2");
    expect(c.disabledNodes).toContain("bus.fx2");
  });

  it("warns the stereo-channel EQ drops out at 176.4 / 192 kHz, not at 96 kHz", () => {
    for (const id of ["URX22", "URX44", "URX44V"] as const) {
      expect(rateConstraints(getModel(id), 96000).warnings).not.toContain("stereoEq");
      expect(rateConstraints(getModel(id), 176400).warnings).toContain("stereoEq");
      expect(rateConstraints(getModel(id), 192000).warnings).toContain("stereoEq");
    }
  });

  it("treats 176.4 kHz the same as 192 kHz", () => {
    const a = rateConstraints(getModel("URX22"), 176400);
    const b = rateConstraints(getModel("URX22"), 192000);
    expect(a).toEqual(b);
  });
});

describe("trackCountCeiling", () => {
  // The user guide's own table (RECORDER menu). Every selectable rate is asked, so a rate
  // added to SAMPLE_RATES without a ceiling of its own is a failure here rather than a
  // silent 16.
  it.each([
    [44100, 16],
    [48000, 16],
    [88200, 8],
    [96000, 8],
    [176400, 2],
    [192000, 2],
  ])("caps the recorder at %i Hz to %i tracks", (rate, ceiling) => {
    expect(trackCountCeiling(rate)).toBe(ceiling);
  });

  it("has a ceiling for every selectable rate", () => {
    for (const rate of SAMPLE_RATES) expect([2, 8, 16]).toContain(trackCountCeiling(rate));
  });

  // The boundaries are the whole of it: 48 kHz keeps 16 and the next rate up does not,
  // 96 kHz keeps 8 and the next rate up does not. A ceiling written with >= instead of >
  // moves both by one rate and nothing else here would notice.
  it("changes only where the guide's table changes", () => {
    expect(trackCountCeiling(48000)).not.toBe(trackCountCeiling(88200));
    expect(trackCountCeiling(96000)).not.toBe(trackCountCeiling(176400));
    expect(trackCountCeiling(44100)).toBe(trackCountCeiling(48000));
    expect(trackCountCeiling(88200)).toBe(trackCountCeiling(96000));
    expect(trackCountCeiling(176400)).toBe(trackCountCeiling(192000));
  });
});

describe("trackCountDrop", () => {
  it("reports the drop the unit will make", () => {
    expect(trackCountDrop(16, 96000)).toEqual({ from: 16, to: 8 });
    expect(trackCountDrop(16, 192000)).toEqual({ from: 16, to: 2 });
    expect(trackCountDrop(8, 192000)).toEqual({ from: 8, to: 2 });
  });

  // A count already at or below the new ceiling loses nothing, and saying so anyway would
  // put an irreversible-loss warning in front of an operator who is losing nothing — which
  // is how a warning stops being read.
  it("says nothing when the count already fits", () => {
    expect(trackCountDrop(8, 96000)).toBeNull();
    expect(trackCountDrop(2, 192000)).toBeNull();
    expect(trackCountDrop(4, 48000)).toBeNull();
    expect(trackCountDrop(16, 48000)).toBeNull();
  });

  // Lowering the rate raises no ceiling the unit will act on: the drop already happened
  // and this function is asked only about what a change costs.
  it("says nothing about lowering the rate", () => {
    expect(trackCountDrop(2, 48000)).toBeNull();
    expect(trackCountDrop(8, 44100)).toBeNull();
  });

  // The count is absent until something has read it off the unit. Guessing a full 16 there
  // would warn on every rate change of an offline plan.
  it("says nothing when the count is not known", () => {
    expect(trackCountDrop(undefined, 192000)).toBeNull();
  });
});

describe("channelEqUnavailable", () => {
  it("is true only for a stereo channel at 176.4 / 192 kHz", () => {
    expect(channelEqUnavailable("ch_5_6", 176400)).toBe(true);
    expect(channelEqUnavailable("ch_5_6", 192000)).toBe(true);
    expect(channelEqUnavailable("ch_5_6", 96000)).toBe(false);
    expect(channelEqUnavailable("ch_5_6", 48000)).toBe(false);
  });

  it("never fires for a mono channel or a bus (their EQ survives high rates)", () => {
    expect(channelEqUnavailable("ch1", 192000)).toBe(false);
    expect(channelEqUnavailable("bus.stereo", 192000)).toBe(false);
    expect(channelEqUnavailable("bus.mix1", 192000)).toBe(false);
  });
});

// The slot facts come off the catalog rather than being listed here, so a family
// added to INSERT_FX_OPTIONS with a new slot joins these cases without an edit.
const bySlot = (options: InsertFxOption[]): Map<InsertFxSlot, InsertFxOption[]> => {
  const map = new Map<InsertFxSlot, InsertFxOption[]>();
  for (const o of options) if (o.slot) map.set(o.slot, [...(map.get(o.slot) ?? []), o]);
  return map;
};
const INPUT_SLOTS = bySlot(INSERT_FX_OPTIONS);

const planAt = (rate: number): ReturnType<typeof emptyPlan> => {
  const plan = emptyPlan("URX44V");
  plan.sampleRate = rate;
  return plan;
};

const urx22PlanAt = (rate: number): ReturnType<typeof emptyPlan> => {
  const plan = emptyPlan("URX22");
  plan.sampleRate = rate;
  return plan;
};

describe("insertFxMenu", () => {
  const u44v = getModel("URX44V");
  const lockOf = (menu: InsertFxMenuEntry[], label: string): string | null =>
    menu.find((e) => e.option.label === label)!.lock;

  it("offers the node's own option list, locking an effect above its own rate ceiling", () => {
    for (const rate of SAMPLE_RATES) {
      const menu = insertFxMenu(u44v, planAt(rate), "ch1");
      expect(menu.map((e) => e.option)).toEqual(INSERT_FX_OPTIONS);
      for (const e of menu) {
        const overCeiling = e.option.maxRate !== undefined && rate > e.option.maxRate;
        expect(e.lock).toBe(overCeiling ? "rate" : null);
      }
      // No Effect has no ceiling and no slot: it is always selectable.
      expect(lockOf(menu, "No Effect")).toBeNull();
    }
  });

  // The device facts behind the loop above (user guide p.180), named so a ceiling
  // mistyped in the catalog cannot pass by agreeing with itself.
  it("keeps Pitch Fix to 48 kHz, the amps to 96 kHz, and nothing above that", () => {
    expect(lockOf(insertFxMenu(u44v, planAt(48000), "ch1"), "Pitch Fix")).toBeNull();
    expect(lockOf(insertFxMenu(u44v, planAt(96000), "ch1"), "Pitch Fix")).toBe("rate");
    expect(lockOf(insertFxMenu(u44v, planAt(96000), "ch1"), "Clean")).toBeNull();
    expect(lockOf(insertFxMenu(u44v, planAt(192000), "ch1"), "Clean")).toBe("rate");
    expect(insertFxFree(insertFxMenu(u44v, planAt(192000), "ch1"))).toEqual([]);
  });

  it("adopts the same catalog and rate ceilings for the URX22 routes", () => {
    const u22 = getModel("URX22");
    for (const nodeId of ["ch1", "ch2"]) {
      expect(insertFxMenu(u22, urx22PlanAt(48000), nodeId).map((e) => e.option)).toEqual(INSERT_FX_OPTIONS);
      expect(lockOf(insertFxMenu(u22, urx22PlanAt(96000), nodeId), "Pitch Fix")).toBe("rate");
      expect(lockOf(insertFxMenu(u22, urx22PlanAt(96000), nodeId), "Clean")).toBeNull();
      expect(insertFxFree(insertFxMenu(u22, urx22PlanAt(192000), nodeId))).toEqual([]);
    }
    for (const nodeId of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
      expect(insertFxMenu(u22, urx22PlanAt(96000), nodeId).map((e) => e.option)).toEqual(OUTPUT_INSERT_FX_OPTIONS);
      expect(insertFxFree(insertFxMenu(u22, urx22PlanAt(192000), nodeId))).toEqual([]);
    }
    expect(insertFxMenu(u22, urx22PlanAt(48000), "ch_3_4")).toEqual([]);
  });

  it("locks every option of a slot another node holds, and only that slot", () => {
    expect(INPUT_SLOTS.size).toBeGreaterThan(1); // else "only that slot" is vacuous
    for (const [slot, options] of INPUT_SLOTS) {
      const plan = planAt(48000); // no effect is rate-locked here, so every lock is the slot's
      plan.nodeParams["ch1"] = { insertFx: options[0].value };
      for (const e of insertFxMenu(u44v, plan, "ch2")) {
        expect(e.lock).toBe(e.option.slot === slot ? "slot" : null);
      }
    }
  });

  it("does not hold a node's own selection against itself", () => {
    for (const [, options] of INPUT_SLOTS) {
      const plan = planAt(48000);
      plan.nodeParams["ch1"] = { insertFx: options[0].value };
      expect(insertFxMenu(u44v, plan, "ch1").every((e) => e.lock === null)).toBe(true);
    }
  });

  // A STEREO-linked pair holds one effect between them on the unit, and the app mirrors
  // the selection onto both members — so the census counts the pair once and the pair's
  // own menu must not lock against what the app itself wrote. The gate is Signal Type:
  // the unit mirrors in PAN mode too.
  it("does not hold a linked partner's mirrored selection against either member", () => {
    // While the pair is linked a mono-only option reports "link" before the slot is asked,
    // so only a family with no mono-only member can show a slot lock here at all. Without a
    // family like that the loop below asserts the absence of something that could not have
    // appeared — the same emptiness guard `INPUT_SLOTS.size` carries above.
    expect([...INPUT_SLOTS.values()].some((options) => options.every((o) => !o.monoOnly))).toBe(true);
    for (const panBal of [PAN_BAL_BAL, PAN_BAL_PAN]) {
      for (const [, options] of INPUT_SLOTS) {
        const plan = planAt(48000);
        plan.nodeParams["ch1"] = { stereoLink: true, panBal, insertFx: options[0].value };
        plan.nodeParams["ch2"] = { insertFx: options[0].value };
        // The slot lock is the one this is about: whatever else a linked pair refuses,
        // it never refuses its own claim. A mono-only family is refused as "link" here
        // and is covered on its own below.
        expect(insertFxMenu(u44v, plan, "ch1").some((e) => e.lock === "slot")).toBe(false);
        expect(insertFxMenu(u44v, plan, "ch2").some((e) => e.lock === "slot")).toBe(false);
        // The pair still holds the slot against an unrelated channel.
        expect(lockOf(insertFxMenu(u44v, plan, "ch3"), options[0].label)).toBe("slot");
      }
    }
  });

  // Signal Type = STEREO leaves the pair the two companders and nothing else: the guitar
  // amps and Pitch Fix are mono-channel effects (user guide, Appendix > Effect list —
  // "Cannot be used when Signal Type is stereo"), while a compander inserted on such a
  // pair runs in stereo across it. Both of a model's MONO IN pairs answer alike.
  describe("a STEREO-linked pair", () => {
    const linkedPlan = (
      primary: string,
      panBal = PAN_BAL_BAL,
      modelId: "URX44V" | "URX44" = "URX44V",
    ): ReturnType<typeof emptyPlan> => {
      const plan = emptyPlan(modelId);
      plan.sampleRate = 48000;
      plan.nodeParams[primary] = { stereoLink: true, panBal };
      return plan;
    };

    it("locks the mono-only effects on both members of either pair, in PAN and in BAL", () => {
      for (const panBal of [PAN_BAL_BAL, PAN_BAL_PAN]) {
        for (const [modelId, primary, members] of [
          ["URX44V", "ch1", ["ch1", "ch2"]],
          ["URX44V", "ch3", ["ch3", "ch4"]],
          // URX44 has the same two pairs and the rule is stated of every model that has
          // one, so it runs the same loop rather than being taken on trust from the
          // model-independent code path.
          ["URX44", "ch1", ["ch1", "ch2"]],
          ["URX44", "ch3", ["ch3", "ch4"]],
        ] as const) {
          const model = getModel(modelId);
          const plan = linkedPlan(primary, panBal, modelId);
          for (const member of members) {
            const menu = insertFxMenu(model, plan, member);
            for (const e of menu) expect(e.lock).toBe(e.option.monoOnly ? "link" : null);
            // Named, so a catalog that stopped flagging one of them cannot pass by
            // agreeing with the loop above.
            expect(lockOf(menu, "Pitch Fix")).toBe("link");
            expect(lockOf(menu, "Clean")).toBe("link");
            expect(lockOf(menu, "Compander-H")).toBeNull();
            expect(lockOf(menu, "Compander-S")).toBeNull();
            // Giving the slot back is what a locked strip needs most.
            expect(lockOf(menu, "No Effect")).toBeNull();
            expect(insertFxFree(menu).map((o) => o.label)).toEqual(["Compander-H", "Compander-S"]);
          }
        }
      }
    });

    it("leaves the other pair and the unlinked state alone", () => {
      const plan = linkedPlan("ch1");
      for (const nodeId of ["ch3", "ch4"]) {
        expect(insertFxMenu(u44v, plan, nodeId).every((e) => e.lock === null)).toBe(true);
      }
      expect(insertFxMenu(u44v, planAt(48000), "ch1").every((e) => e.lock === null)).toBe(true);
    });

    it("answers the rate first, so its menu is still entirely rate-locked above every ceiling", () => {
      const plan = linkedPlan("ch1");
      plan.sampleRate = 192000;
      const menu = insertFxMenu(u44v, plan, "ch1");
      for (const e of menu) expect(e.lock).toBe(e.option.value === INSERT_FX_NONE ? null : "rate");
      expect(insertFxAllRateLocked(menu)).toBe(true);
    });

    it("locks them on the URX22 pair too", () => {
      const u22 = getModel("URX22");
      const plan = urx22PlanAt(48000);
      plan.nodeParams["ch1"] = { stereoLink: true, panBal: PAN_BAL_BAL };
      for (const nodeId of ["ch1", "ch2"]) {
        const menu = insertFxMenu(u22, plan, nodeId);
        expect(lockOf(menu, "Pitch Fix")).toBe("link");
        expect(insertFxFree(menu).map((o) => o.label)).toEqual(["Compander-H", "Compander-S"]);
      }
    });

    it("does not reach an output bus, which has no Signal Type", () => {
      // Two independent things keep a bus out of this rule, and the case says which: no
      // output effect is mono-only, and a bus is on no pair. Asserting only the menu leaves
      // it green under a gate that read the whole plan rather than the node's own pair —
      // and green on the revision before the lock existed at all.
      expect(OUTPUT_INSERT_FX_OPTIONS.every((o) => !o.monoOnly)).toBe(true);
      const plan = linkedPlan("ch1");
      // A bus carrying the flag itself: it belongs to no pair, so the flag names nothing.
      plan.nodeParams["bus.mix1"] = { stereoLink: true };
      for (const nodeId of ["bus.stereo", "bus.mix1", "bus.mix2"]) {
        expect(isStereoLinkedPair(u44v, plan, nodeId), nodeId).toBe(false);
        expect(insertFxMenu(u44v, plan, nodeId).every((e) => e.lock === null)).toBe(true);
      }
    });

    // The OTHER order in the chain, and the one nothing was reading: with the amp slot
    // taken by an unrelated channel, a mono-only entry is refused for BOTH reasons at once
    // and only the order decides which the operator is shown. Asking the slot first sends
    // them to release an effect whose release changes nothing here, which is the very
    // sentence this branch exists to stop showing.
    it("names the pair's rule, not the slot, where a mono-only family is held elsewhere", () => {
      const plan = linkedPlan("ch1");
      plan.nodeParams["ch4"] = { insertFx: INSERT_FX_OPTIONS.find((o) => o.slot === "amp")!.value };
      const menu = insertFxMenu(u44v, plan, "ch1");
      expect(lockOf(menu, "Clean")).toBe("link");
      // The control: the same channel's compander is NOT mono-only, so a slot taken there
      // still reports the slot — without it, a chain that answered "link" for everything
      // would pass the line above.
      plan.nodeParams["ch3"] = { insertFx: INSERT_FX_OPTIONS.find((o) => o.slot === "compander")!.value };
      expect(lockOf(insertFxMenu(u44v, plan, "ch1"), "Compander-H")).toBe("slot");
    });

    // The pair is one holder because it holds ONE effect. Two different ones is a document
    // the unit cannot take, and collapsing it would hide the collision rather than report
    // it — the slot warning is what surfaced this state before the collapse existed.
    it("counts a pair holding two different effects as two holders", () => {
      const plan = linkedPlan("ch1");
      const [h, s] = ["Compander-H", "Compander-S"].map(
        (label) => INSERT_FX_OPTIONS.find((o) => o.label === label)!.value,
      );
      plan.nodeParams["ch1"] = { ...plan.nodeParams["ch1"], insertFx: h };
      plan.nodeParams["ch2"] = { insertFx: s };
      expect(insertFxCensus(u44v, plan).get("compander")).toEqual(["ch1", "ch2"]);
      // The control: the same pair agreeing collapses to one, which is what the collapse
      // was added for — without it this case passes on a census that never collapses.
      plan.nodeParams["ch2"] = { insertFx: h };
      expect(insertFxCensus(u44v, plan).get("compander")).toEqual(["ch1"]);
    });

    it("still reports the slot when the companders are held elsewhere", () => {
      const plan = linkedPlan("ch1");
      plan.nodeParams["ch3"] = { insertFx: INSERT_FX_OPTIONS.find((o) => o.slot === "compander")!.value };
      const menu = insertFxMenu(u44v, plan, "ch1");
      expect(lockOf(menu, "Compander-H")).toBe("slot");
      expect(lockOf(menu, "Compander-S")).toBe("slot");
      expect(lockOf(menu, "Clean")).toBe("link");
      expect(insertFxFree(menu)).toEqual([]);
    });
  });

  it("shares the out-dyn slot across the output buses without touching the channel menus", () => {
    const plan = planAt(48000);
    plan.nodeParams["bus.stereo"] = { insertFx: OUTPUT_INSERT_FX_OPTIONS.find((o) => o.slot === "out-dyn")!.value };
    // Every output effect is on that one slot, so a MIX bus has nothing left to take.
    expect(insertFxFree(insertFxMenu(u44v, plan, "bus.mix1"))).toEqual([]);
    // The channels' compander is a different slot, so their menus stay open.
    expect(insertFxMenu(u44v, plan, "ch1").every((e) => e.lock === null)).toBe(true);
  });

  it("is empty for a node with no insert FX", () => {
    expect(insertFxMenu(u44v, planAt(48000), "ch_5_6")).toEqual([]);
    expect(insertFxAllRateLocked([])).toBe(false);
  });

  it("drops No Effect and both lock reasons from the free list", () => {
    const plan = planAt(96000); // Pitch Fix is out on rate
    plan.nodeParams["ch1"] = { insertFx: INPUT_SLOTS.get("compander")![0].value };
    const menu = insertFxMenu(u44v, plan, "ch2");
    const free = insertFxFree(menu);
    expect(free.map((o) => o.label)).toEqual(["Clean", "Crunch", "Lead", "Drive"]);
    expect(free.some((o) => o.value === INSERT_FX_NONE)).toBe(false);
    for (const e of menu) expect(free.includes(e.option)).toBe(e.lock === null && e.option.value !== INSERT_FX_NONE);
  });
});

describe("insertFxAllRateLocked", () => {
  const u44v = getModel("URX44V");

  it("is true only above every effect's ceiling", () => {
    for (const rate of SAMPLE_RATES) {
      const locked = insertFxAllRateLocked(insertFxMenu(u44v, planAt(rate), "ch1"));
      expect(locked).toBe(rate > 96000);
    }
  });

  it("ignores a slot lock — a menu can be empty of free effects without the rate", () => {
    const plan = planAt(48000);
    plan.nodeParams["bus.stereo"] = { insertFx: OUTPUT_INSERT_FX_OPTIONS.find((o) => o.slot === "out-dyn")!.value };
    const menu = insertFxMenu(u44v, plan, "bus.mix1");
    expect(insertFxFree(menu)).toEqual([]);
    expect(insertFxAllRateLocked(menu)).toBe(false);
  });
});

describe("insertFxSelectedEntry", () => {
  const u44v = getModel("URX44V");
  const valueOf = (label: string): number => INSERT_FX_OPTIONS.find((o) => o.label === label)!.value;
  const holding = (rate: number, label: string) => {
    const plan = planAt(rate);
    plan.nodeParams.ch1 = { insertFx: valueOf(label) };
    return { plan, menu: insertFxMenu(u44v, plan, "ch1") };
  };

  it("reports the HELD effect's own ceiling, which the menu-wide answer misses", () => {
    // 88.2 kHz is above Pitch Fix's 48 and below every amp's and compander's 96, so the
    // node is off while six effects in the same menu still run.
    const { plan, menu } = holding(88200, "Pitch Fix");
    expect(insertFxSelectedEntry(menu, plan.nodeParams.ch1!.insertFx)?.lock).toBe("rate");
    expect(insertFxAllRateLocked(menu)).toBe(false);
    expect(insertFxFree(menu).length).toBeGreaterThan(0);
  });

  it("is null where the held effect runs", () => {
    const { plan, menu } = holding(88200, "Clean");
    expect(insertFxSelectedEntry(menu, plan.nodeParams.ch1!.insertFx)?.lock).toBeNull();
  });

  it("is null for a node holding nothing — a rate takes nothing away from No Effect", () => {
    const menu = insertFxMenu(u44v, planAt(192000), "ch1");
    expect(insertFxSelectedEntry(menu, undefined)).toBeNull();
    expect(insertFxSelectedEntry(menu, INSERT_FX_NONE)).toBeNull();
    expect(insertFxAllRateLocked(menu)).toBe(true);
  });

  it("reports a slot taken by another node", () => {
    const plan = planAt(48000);
    plan.nodeParams.ch1 = { insertFx: valueOf("Clean") };
    plan.nodeParams.ch2 = { insertFx: valueOf("Crunch") };
    // Both claim the one device-wide amp slot, so each reads the other as holding it.
    expect(insertFxSelectedEntry(insertFxMenu(u44v, plan, "ch2"), plan.nodeParams.ch2!.insertFx)?.lock).toBe("slot");
  });

  it("answers null for a value this model's own control does not offer", () => {
    // A readback can carry an effect the app's table has no row for; it has no ceiling
    // to read, and claiming one would name a number nothing measured.
    const menu = insertFxMenu(u44v, planAt(48000), "ch1");
    expect(insertFxSelectedEntry(menu, 4242)).toBeNull();
  });
});

describe("insertFxRateLock", () => {
  const u44v = getModel("URX44V");
  const valueOf = (label: string): number => INSERT_FX_OPTIONS.find((o) => o.label === label)!.value;

  it("reads the held effect's own ceiling, and hands back the entry that carried it", () => {
    const plan = planAt(88200);
    plan.nodeParams.ch1 = { insertFx: valueOf("Pitch Fix") };
    const { locked, entry } = insertFxRateLock(insertFxMenu(u44v, plan, "ch1"), plan.nodeParams.ch1.insertFx);
    expect(locked).toBe(true);
    expect(entry?.option.label).toBe("Pitch Fix");
  });

  it("is unlocked where the held effect runs", () => {
    const plan = planAt(88200);
    plan.nodeParams.ch1 = { insertFx: valueOf("Clean") };
    expect(insertFxRateLock(insertFxMenu(u44v, plan, "ch1"), plan.nodeParams.ch1.insertFx).locked).toBe(false);
  });

  it("falls back to the menu-wide answer for a held value the node's own control does not list", () => {
    // A bus holding a CHANNEL effect — a shape a device read or a hand-edited plan can
    // land, since the loader does not gate the value. There is no entry to read a ceiling
    // from, and above 96 kHz nothing runs whatever the value names. Without the fallback
    // this reads unlocked and the surfaces hand out a live editor for an effect that is
    // off, which is what the CONSOLE chip and the Inspector already refuse to do.
    const plan = planAt(192000);
    plan.nodeParams["bus.mix1"] = { insertFx: valueOf("Pitch Fix") };
    const menu = insertFxMenu(u44v, plan, "bus.mix1");
    expect(insertFxSelectedEntry(menu, plan.nodeParams["bus.mix1"].insertFx)).toBeNull();
    expect(insertFxAllRateLocked(menu)).toBe(true);
    expect(insertFxRateLock(menu, plan.nodeParams["bus.mix1"].insertFx).locked).toBe(true);
  });

  it("leaves an unlisted value unlocked while the menu still offers something", () => {
    // The other half of the fallback: the menu-wide answer is false at 48 kHz, so an
    // unreadable ceiling does not turn into a claim that the effect is off.
    const menu = insertFxMenu(u44v, planAt(48000), "bus.mix1");
    expect(insertFxRateLock(menu, 4242).locked).toBe(false);
  });
});

describe("formatRate", () => {
  it("renders kHz with a fractional part where needed", () => {
    expect(formatRate(48000)).toBe("48 kHz");
    expect(formatRate(44100)).toBe("44.1 kHz");
    expect(formatRate(176400)).toBe("176.4 kHz");
  });
});

describe("directOutTarget", () => {
  const u44v = getModel("URX44V");

  it("classifies a channel tap by destination — an output or a MONITOR vs microSD Rec", () => {
    expect(directOutTarget(u44v, ref("ch_5_6", "out"), ref("out.usbmain_b", "in"))).toBe("out");
    expect(directOutTarget(u44v, ref("ch_5_6", "out"), ref("out.sdrec.t1", "in"))).toBe("sdRec");
    // A channel at MAIN / LINE or a MONITOR leaves the same Rec Point.
    for (const to of ["out.main", "out.line", "bus.mon1", "bus.mon2"])
      expect(directOutTarget(u44v, ref("ch3", "out"), ref(to, "in")), to).toBe("out");
  });

  it("is null for a channel's input source (an input, not a channel, feeds it)", () => {
    expect(directOutTarget(u44v, ref("in.aux", "out"), ref("ch_5_6", "in"))).toBeNull();
  });

  it("is null for a bus source into the same direct out (post-Ducker)", () => {
    expect(directOutTarget(u44v, ref("bus.stereo", "out"), ref("out.usbmain_b", "in"))).toBeNull();
    expect(directOutTarget(u44v, ref("bus.mix1", "out"), ref("out.usbmain_b", "in"))).toBeNull();
    expect(directOutTarget(u44v, ref("bus.stream", "out"), ref("bus.mon1", "in"))).toBeNull();
  });

  it("is null for a bus send (not a patch/record)", () => {
    expect(directOutTarget(u44v, ref("ch_5_6", "out"), ref("bus.stereo", "in"))).toBeNull();
  });
});

describe("duckerBypassWarnings", () => {
  const u44v = getModel("URX44V");

  it("reports nothing when no ducker is on", () => {
    const plan = emptyPlan("URX44V");
    plan.connections.push({ from: ref("ch_5_6", "out"), to: ref("out.usbmain_b", "in"), kind: "patch" });
    expect(duckerBypassWarnings(u44v, plan)).toEqual([]);
  });

  it("reports nothing when the ducked channel has no direct out", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["out.ducker1"] = { duckerOn: true };
    plan.connections.push({ from: ref("ch_5_6", "out"), to: ref("bus.stereo", "in"), kind: "send" });
    expect(duckerBypassWarnings(u44v, plan)).toEqual([]);
  });

  it("flags a channel whose ducker is on and is tapped to a USB direct out", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["out.ducker1"] = { duckerOn: true };
    plan.connections.push({ from: ref("ch_5_6", "out"), to: ref("out.usbmain_b", "in"), kind: "patch" });
    expect(duckerBypassWarnings(u44v, plan)).toEqual(["ch_5_6"]);
  });

  it("flags a channel whose ducker is on and is tapped to MAIN OUT or a MONITOR", () => {
    for (const [to, kind] of [
      ["out.main", "patch"],
      ["bus.mon1", "source"],
    ] as const) {
      const plan = emptyPlan("URX44V");
      plan.nodeParams["out.ducker1"] = { duckerOn: true };
      plan.connections.push({ from: ref("ch_5_6", "out"), to: ref(to, "in"), kind });
      expect(duckerBypassWarnings(u44v, plan), to).toEqual(["ch_5_6"]);
    }
  });

  it("does not flag a microSD Rec tap (dry recording is intentional)", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["out.ducker1"] = { duckerOn: true };
    plan.connections.push({ from: ref("ch_5_6", "out"), to: ref("out.sdrec.t1", "in"), kind: "record" });
    expect(duckerBypassWarnings(u44v, plan)).toEqual([]);
  });

  it("does not flag a bus-sourced USB out (the duck is already in the bus)", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["out.ducker1"] = { duckerOn: true };
    plan.connections.push({ from: ref("bus.stereo", "out"), to: ref("out.usbmain_b", "in"), kind: "patch" });
    expect(duckerBypassWarnings(u44v, plan)).toEqual([]);
  });

  // Two independent ducked channels, each tapped to a USB direct out, must each be
  // flagged (the warning is per host, not a single boolean). Discover the ducker→host
  // mapping from the model so the pairing stays correct if build.ts renumbers.
  it("flags every ducked-and-tapped channel, not just the first", () => {
    const duckers = u44v.nodes.filter((n) => n.kind === "ducker" && n.attachTo);
    expect(duckers.length).toBeGreaterThanOrEqual(2);
    const [d1, d2] = duckers;
    const plan = emptyPlan("URX44V");
    plan.nodeParams[d1.id] = { duckerOn: true };
    plan.nodeParams[d2.id] = { duckerOn: true };
    plan.connections.push(
      { from: ref(d1.attachTo!, "out"), to: ref("out.usbmain_b", "in"), kind: "patch" },
      { from: ref(d2.attachTo!, "out"), to: ref("out.usbsub", "in"), kind: "patch" },
    );
    expect(duckerBypassWarnings(u44v, plan).sort()).toEqual([d1.attachTo, d2.attachTo].sort());
  });

  // A host tapped to BOTH a USB out and a microSD Rec out is still flagged exactly once
  // for the USB tap; the SD tap neither adds a second entry nor suppresses the warning.
  it("flags a host once when it feeds both a USB out and a microSD Rec out", () => {
    const d = u44v.nodes.find((n) => n.kind === "ducker" && n.attachTo)!;
    const host = d.attachTo!;
    const plan = emptyPlan("URX44V");
    plan.nodeParams[d.id] = { duckerOn: true };
    plan.connections.push(
      { from: ref(host, "out"), to: ref("out.usbmain_b", "in"), kind: "patch" },
      { from: ref(host, "out"), to: ref("out.sdrec.t1", "in"), kind: "record" },
    );
    expect(duckerBypassWarnings(u44v, plan)).toEqual([host]);
  });
});

describe("channelDuckerOn", () => {
  const u44v = getModel("URX44V");

  it("is true only when the channel's hung ducker is on", () => {
    const plan = emptyPlan("URX44V");
    expect(channelDuckerOn(u44v, plan, "ch_5_6")).toBe(false); // factory ducker off
    plan.nodeParams["out.ducker1"] = { duckerOn: true }; // ducker1 hangs on ch_5_6
    expect(channelDuckerOn(u44v, plan, "ch_5_6")).toBe(true);
    expect(channelDuckerOn(u44v, plan, "ch_7_8")).toBe(false); // a different channel's ducker
  });
});

describe("outputMono", () => {
  const patch = (plan: ReturnType<typeof emptyPlan>, from: string, to: string): void => {
    plan.connections.push({ from: ref(from, "out"), to: ref(to, "in"), kind: "patch" });
  };

  it("reports no mono on an unpatched output", () => {
    expect(outputMono(emptyPlan("URX44V"), "out.main")).toEqual({ via: "none" });
  });

  // The factory arrangement. It is legal and common, which is why this state is
  // stated rather than warned about.
  it("reports no mono for a STEREO / MIX / STREAMING patch", () => {
    for (const src of ["bus.stereo", "bus.mix1", "bus.stream"]) {
      const plan = emptyPlan("URX44V");
      patch(plan, src, "out.main");
      expect(outputMono(plan, "out.main")).toEqual({ via: "none" });
    }
  });

  it("names the monitor bus a patch passes through, and its switch state", () => {
    const plan = emptyPlan("URX44V");
    patch(plan, "bus.mon1", "out.main");
    expect(outputMono(plan, "out.main")).toEqual({ via: "monitor", monitorId: "bus.mon1", on: false });
    plan.nodeParams["bus.mon1"] = { mono: true };
    expect(outputMono(plan, "out.main")).toEqual({ via: "monitor", monitorId: "bus.mon1", on: true });
  });

  // Halves held apart: the row reads the source of the L half, whichever order the document
  // lists the wires in, so the same halves always read the same.
  it("reads the MONITOR of the L half, whatever order the wires are in", () => {
    const lanes = (from: string, l: Record<string, string>) => ({
      from: ref(from, "out"),
      to: ref("out.main", "in"),
      kind: "patch" as const,
      lanes: l,
    });
    for (const [other, otherOn] of [
      ["bus.mix1", false],
      ["bus.mon2", false],
    ] as const) {
      const wires = [lanes("bus.mon1", { L: "L" }), lanes(other, { R: "R" })];
      for (const order of [wires, [...wires].reverse()]) {
        const plan = emptyPlan("URX44V");
        plan.nodeParams["bus.mon1"] = { mono: true };
        plan.nodeParams["bus.mon2"] = { mono: otherOn };
        plan.connections.push(...order);
        expect(outputMono(plan, "out.main"), other).toEqual({ via: "monitor", monitorId: "bus.mon1", on: true });
      }
    }
    // Nothing on the L half: nothing there to switch.
    const r = emptyPlan("URX44V");
    r.connections.push(lanes("bus.mon1", { R: "R" }));
    expect(outputMono(r, "out.main")).toEqual({ via: "none" });
  });

  // The value reaches the device as `np.mono ? 1 : 0` (translate.ts) and the load funnel
  // lets a finite numeric leaf through unchecked, so a plan authored elsewhere can carry
  // `mono: 1`. That unit IS summing to mono; a strict `=== true` here would report OFF
  // about it.
  it("reads the switch the way the device write reads it", () => {
    const plan = emptyPlan("URX44V");
    patch(plan, "bus.mon1", "out.main");
    plan.nodeParams["bus.mon1"] = { mono: 1 as unknown as boolean };
    expect(outputMono(plan, "out.main")).toEqual({ via: "monitor", monitorId: "bus.mon1", on: true });
    plan.nodeParams["bus.mon1"] = { mono: 0 as unknown as boolean };
    expect(outputMono(plan, "out.main")).toEqual({ via: "monitor", monitorId: "bus.mon1", on: false });
  });

  // The A/B rig: MAIN through a mono-switched monitor, LINE straight from STEREO.
  // Each output answers from its own patch, so the stereo half is not contaminated
  // by the mono one — the reason no plan-wide predicate can call either a mistake.
  it("answers per output", () => {
    const plan = emptyPlan("URX44V");
    plan.nodeParams["bus.mon2"] = { mono: true };
    patch(plan, "bus.mon2", "out.main");
    patch(plan, "bus.stereo", "out.line");
    expect(outputMono(plan, "out.main")).toEqual({ via: "monitor", monitorId: "bus.mon2", on: true });
    expect(outputMono(plan, "out.line")).toEqual({ via: "none" });
  });
});

describe("canPatchFromMonitor / isMonitorBus", () => {
  // The scope rule: the row exists on the analog outputs, whose own source list offers
  // a MONITOR bus. A USB output and a record track take a MONITOR source over the link
  // too, and still carry no row.
  it("covers MAIN / LINE and excludes the USB and microSD outputs", () => {
    const m = getModel("URX44V");
    expect(canPatchFromMonitor(m, "out.main")).toBe(true);
    expect(canPatchFromMonitor(m, "out.line")).toBe(true);
    for (const id of ["out.usbmain_a", "out.usbmain_b", "out.usbsub", "out.sdrec.t1"])
      expect(canPatchFromMonitor(m, id)).toBe(false);
    // Read from the rules, so a model without LINE OUT answers from its own rules
    // rather than from a list that has to remember the URX22 is different.
    expect(canPatchFromMonitor(getModel("URX22"), "out.main")).toBe(true);
    expect(canPatchFromMonitor(getModel("URX22"), "out.line")).toBe(false);
  });

  it("covers both monitor buses and nothing else", () => {
    expect(isMonitorBus("bus.mon1")).toBe(true);
    expect(isMonitorBus("bus.mon2")).toBe(true);
    for (const id of ["bus.stereo", "bus.mix1", "bus.stream", "out.main"]) expect(isMonitorBus(id)).toBe(false);
  });

  // Every id the two sets name has to exist on the models that carry it, or the
  // row silently never renders. The URX22 has no LINE OUT, so it is checked on
  // the models that do.
  it("names nodes the models actually have", () => {
    for (const id of ["out.main", "bus.mon1", "bus.mon2"])
      for (const m of ["URX22", "URX44", "URX44V"] as const)
        expect(getModel(m).nodes.some((n) => n.id === id)).toBe(true);
    for (const m of ["URX44", "URX44V"] as const) expect(getModel(m).nodes.some((n) => n.id === "out.line")).toBe(true);
    expect(getModel("URX22").nodes.some((n) => n.id === "out.line")).toBe(false);
  });
});

describe("sample-rate table", () => {
  it("includes the default rate", () => {
    expect(SAMPLE_RATES).toContain(DEFAULT_SAMPLE_RATE);
  });
});

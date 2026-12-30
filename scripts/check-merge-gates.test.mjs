// Pins the merge-gate checker, which nothing else covers: it is the only guard over the
// status checks a merge waits for, and defects in its ref matcher have been found by
// hand-run fixtures that were then thrown away. These are those fixtures, kept.
//
// The shape of every case is the same, and it is the one that matters for a checker: an
// arrangement that is WRONG must produce a finding, and the arrangement it is a mutation
// of must not. A rule that only ever gets shown broken input can be a rule that always
// fires; a rule that only ever gets shown good input can be one that never does.
//
// Driven through `inspect`, which is the same composition the command runs — only the
// reads are the caller's here.

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { inspect, PatternError, refMatches } from "./check-merge-gates.mjs";

const MANIFEST = JSON.stringify({ integration_id: 15368, contexts: ["gate"] });

// A workflow that satisfies every rule: no trigger filter, one gate that waits for the
// only other job, `if: always()`, a step that reads what the gate waited for on every run
// and exits non-zero, and a job that writes the output the gate asks it for.
const VERDICT = `      - name: fail unless every job passed
        env:
          NEEDS: \${{ toJSON(needs) }}
          JOBS: work
        run: |
          exit 1
`;
const RAN = `    outputs:
      ran: \${{ steps.ran.outputs.ran }}
    steps:
      - id: ran
        run: echo "ran=true" >> "$GITHUB_OUTPUT"
`;
const HEALTHY = `name: A
on:
  pull_request:
  push:
    branches: [main]
jobs:
  gate:
    needs: [work]
    if: always()
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
${VERDICT}  work:
    runs-on: ubuntu-latest
    timeout-minutes: 5
${RAN}      - run: echo work
`;

const run = (text, { manifest = MANIFEST } = {}) =>
  inspect({ workflowSources: [{ path: ".github/workflows/a.yml", text }], manifestSource: manifest });

const findingsOf = (text, options) => run(text, options).findings;

describe("the arrangement a merge condition needs", () => {
  it("passes the healthy workflow", () => {
    const { findings, seen } = run(HEALTHY);
    expect(findings).toEqual([]);
    expect(seen.get("gate")).toBe(".github/workflows/a.yml");
  });

  // Rule 1. A workflow skipped by a trigger filter reports no check run at all, so the
  // required context can never arrive and the pull request can never merge.
  it.each(["paths", "paths-ignore", "branches", "branches-ignore"])("rejects an `on.pull_request.%s` filter", (key) => {
    const text = HEALTHY.replace("  pull_request:\n", `  pull_request:\n    ${key}:\n      - 'docs/**'\n`);
    expect(findingsOf(text).join("\n")).toContain(`on.pull_request.${key}`);
  });

  // Rule 1b. Narrowing `types` is the same hazard, quieter: the context exists on the
  // first commit and never on the head that gets merged.
  it("rejects a narrowed `types`, and accepts one that only adds", () => {
    const narrowed = HEALTHY.replace("  pull_request:\n", "  pull_request:\n    types: [opened]\n");
    expect(findingsOf(narrowed).join("\n")).toContain("omits synchronize, reopened");

    const widened = HEALTHY.replace(
      "  pull_request:\n",
      "  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\n",
    );
    expect(findingsOf(widened)).toEqual([]);
  });

  // A filter written as a flow mapping is the same filter. The reader used to store it as
  // a value and report "no filter", which is the failure this whole file exists to catch.
  it("refuses an inline `pull_request:` rather than reading it as unfiltered", () => {
    const text = HEALTHY.replace("  pull_request:\n", '  pull_request: { paths: ["docs/**"] }\n');
    expect(findingsOf(text).join("\n")).toContain("carries an inline value");
  });

  it("refuses `on:` written as a flow list", () => {
    const text = HEALTHY.replace("on:\n  pull_request:\n  push:\n    branches: [main]\n", "on: [pull_request, push]\n");
    expect(findingsOf(text).join("\n")).toContain("flow list");
  });

  // Rule 2. A matrix job reports "gate (1)" per combination and never the bare name.
  it("rejects a matrix job as a required context", () => {
    const text = HEALTHY.replace(
      "  gate:\n    needs: [work]\n",
      "  gate:\n    strategy:\n      matrix:\n        shard: [1, 2]\n    needs: [work]\n",
    );
    expect(findingsOf(text).join("\n")).toContain("matrix job");
  });

  it("rejects a required context whose inline matrix key is quoted", () => {
    const text = HEALTHY.replace(
      "  gate:\n    needs: [work]\n",
      '  gate:\n    strategy: {"matrix": {"shard": [1, 2]}}\n    needs: [work]\n',
    );
    expect(findingsOf(text).join("\n")).toContain("matrix job");
  });

  it("rejects a required context whose matrix is written inline", () => {
    const text = HEALTHY.replace(
      "  gate:\n    needs: [work]\n",
      "  gate:\n    strategy: { matrix: { shard: [1, 2] } }\n    needs: [work]\n",
    );
    expect(findingsOf(text).join("\n")).toContain("matrix job");
  });

  // Rule 3. A skipped job reports success, so a condition on the required job itself is a
  // green that measured nothing.
  it("rejects a condition on the required job", () => {
    const text = HEALTHY.replace("    if: always()\n", "    if: github.event_name == 'push'\n");
    expect(findingsOf(text).join("\n")).toContain("carries `if: github.event_name == 'push'`");
  });

  // Rule 4. `needs:` without `always()` is skipped by a failed dependency — and a skip
  // reports success.
  it("rejects `needs:` without `if: always()`", () => {
    const text = HEALTHY.replace("    if: always()\n", "");
    expect(findingsOf(text).join("\n")).toContain("but not `if: always()`");
  });

  // Rule 5. A job the gate does not wait for is a job whose failure blocks nothing.
  it("rejects a job no gate waits for", () => {
    const text = `${HEALTHY}  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: echo extra\n`;
    expect(findingsOf(text).join("\n")).toContain("does not wait for extra");
  });

  // Rule 6. A cancelled run reports neither success nor failure, so a group a run can be
  // DROPPED from has to be one no second run reporting the same context can join — and
  // cancelling in progress is only one of the two ways a run is dropped: `concurrency.queue`
  // defaults to `single`, which replaces the pending run when the next one arrives. Each
  // arrangement below is shown broken and beside the healthy one it mutates.
  it.each([
    ["a constant group", "gate-fixed"],
    ["a ref-keyed group", "gate-${{ github.ref }}"],
    ["a PR-keyed group with no per-run fallback", "gate-${{ github.event.pull_request.number }}"],
  ])("rejects %s that cancels in progress", (_name, group) => {
    const text = HEALTHY.replace("jobs:\n", `concurrency:\n  group: ${group}\n  cancel-in-progress: true\njobs:\n`);
    expect(findingsOf(text).join("\n")).toContain("can drop a run and is not keyed per run");
  });

  // The same rule at the other level, and in the two forms that would otherwise be read
  // as "no group at all" or "does not cancel".
  it("rejects a ref-keyed cancelling group declared on the job rather than the workflow", () => {
    const text = HEALTHY.replace(
      "  gate:\n    needs:",
      "  gate:\n    concurrency:\n      group: gate-${{ github.ref }}\n      cancel-in-progress: true\n    needs:",
    );
    expect(findingsOf(text).join("\n")).toContain("can drop a run and is not keyed per run");
  });

  it("treats an expression `cancel-in-progress` as cancelling rather than as false", () => {
    const text = HEALTHY.replace(
      "jobs:\n",
      "concurrency:\n  group: gate-${{ github.ref }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\njobs:\n",
    );
    expect(findingsOf(text).join("\n")).toContain("can drop a run and is not keyed per run");
  });

  it("refuses an inline `concurrency:` rather than reading it as no group", () => {
    const text = HEALTHY.replace(
      "jobs:\n",
      "concurrency: { group: 'gate-${{ github.ref }}', cancel-in-progress: true }\njobs:\n",
    );
    expect(findingsOf(text).join("\n")).toContain("carries an inline value");
  });

  // A key that MENTIONS the run id is not a key that varies with it. Both of these
  // evaluate to the same string for every run, and both passed while the test was a
  // substring search.
  it.each([
    ["a comparison", "gate-${{ github.ref }}-${{ github.run_id == 0 }}"],
    ["a short-circuit", "gate-${{ github.ref }}${{ 0 && github.run_id }}"],
  ])("rejects %s that names the run id and does not vary with it", (_name, group) => {
    const text = HEALTHY.replace("jobs:\n", `concurrency:\n  group: ${group}\n  cancel-in-progress: true\njobs:\n`);
    expect(findingsOf(text).join("\n")).toContain("can drop a run and is not keyed per run");
  });

  // The FALLBACK only reaches the run id when the left side is empty off a pull request.
  // `github.ref` is set on every event, so this key mentions the run id and never uses one.
  it("rejects a fallback whose left side is truthy on a push", () => {
    const text = HEALTHY.replace(
      "jobs:\n",
      "concurrency:\n  group: gate-${{ github.ref || github.run_id }}\n  cancel-in-progress: true\njobs:\n",
    );
    expect(findingsOf(text).join("\n")).toContain("can drop a run and is not keyed per run");
  });

  // A `concurrency` block has to be legal before it can be safe: GitHub refuses the
  // workflow, and a workflow that does not run reports no check run at all.
  it("rejects a queue value GitHub does not define", () => {
    const text = HEALTHY.replace(
      "jobs:\n",
      "concurrency:\n  group: gate-${{ github.run_id }}\n  cancel-in-progress: false\n  queue: bogus\njobs:\n",
    );
    expect(findingsOf(text).join("\n")).toContain("the documented values are");
  });

  it("rejects `queue: max` combined with cancelling, even under a per-run key", () => {
    const text = HEALTHY.replace(
      "jobs:\n",
      "concurrency:\n  group: gate-${{ github.run_id }}\n  cancel-in-progress: true\n  queue: max\njobs:\n",
    );
    expect(findingsOf(text).join("\n")).toContain("which GitHub rejects");
  });

  // `cancel-in-progress: false` is not on its own a group nothing is lost from: the
  // default `queue: single` replaces the pending run instead.
  it("rejects a shared group that does not cancel but also does not queue", () => {
    const text = HEALTHY.replace(
      "jobs:\n",
      "concurrency:\n  group: gate-${{ github.ref }}\n  cancel-in-progress: false\njobs:\n",
    );
    expect(findingsOf(text).join("\n")).toContain("can drop a run and is not keyed per run");
  });

  it("accepts the two keys nothing is dropped from", () => {
    // A run id, on its own and as the fallback half of the house idiom.
    for (const group of [
      "gate-${{ github.run_id }}",
      "gate-${{ github.event.pull_request.number || github.run_id }}",
      "gate-${{ github.head_ref || github.run_id }}",
    ]) {
      const text = HEALTHY.replace("jobs:\n", `concurrency:\n  group: ${group}\n  cancel-in-progress: true\njobs:\n`);
      expect(findingsOf(text)).toEqual([]);
    }
    // A shared group that neither cancels nor replaces: `queue: max` raises the pending
    // ceiling to 100, and cannot be combined with cancelling.
    const queued = HEALTHY.replace(
      "jobs:\n",
      "concurrency:\n  group: gate-${{ github.ref }}\n  cancel-in-progress: false\n  queue: max\njobs:\n",
    );
    expect(findingsOf(queued)).toEqual([]);
  });

  // The pull-request half of the idiom is one run per commit only while every subscribed
  // type is one a push raises. `edited` fires alongside a push on the same head (a
  // Dependabot rebase does both), so the two runs share the group and one is dropped.
  describe("a type beyond the defaults", () => {
    const withGroup = (types, group, cancel = "true") =>
      HEALTHY.replace("  pull_request:\n", `  pull_request:\n    types: [${types}]\n`).replace(
        "jobs:\n",
        `concurrency:\n  group: ${group}\n  cancel-in-progress: ${cancel}\njobs:\n`,
      );
    const PR_KEY = "gate-${{ github.event.pull_request.number || github.run_id }}";

    it.each([
      ["cancels", "true"],
      ["replaces a pending run", "false"],
    ])("rejects a pull-request key that %s once `edited` is subscribed", (_name, cancel) => {
      const said = findingsOf(withGroup("opened, synchronize, reopened, edited", PR_KEY, cancel)).join("\n");
      expect(said).toContain("is keyed per pull request");
      expect(said).toContain("edited");
    });

    it("rejects the head-ref spelling of the same key", () => {
      const said = findingsOf(
        withGroup("opened, synchronize, reopened, labeled", "gate-${{ github.head_ref || github.run_id }}"),
      ).join("\n");
      expect(said).toContain("is keyed per pull request");
    });

    it("accepts the same key under the default types, and a run-id key under `edited`", () => {
      expect(findingsOf(withGroup("opened, synchronize, reopened", PR_KEY))).toEqual([]);
      expect(findingsOf(withGroup("opened, synchronize, reopened, edited", "gate-${{ github.run_id }}"))).toEqual([]);
    });

    it("accepts a pull-request key that drops nothing", () => {
      expect(
        findingsOf(
          HEALTHY.replace(
            "  pull_request:\n",
            "  pull_request:\n    types: [opened, synchronize, reopened, edited]\n",
          ).replace("jobs:\n", `concurrency:\n  group: ${PR_KEY}\n  cancel-in-progress: false\n  queue: max\njobs:\n`),
        ),
      ).toEqual([]);
    });
  });

  // Rule 7. The worst outcome: a required check that is green by construction.
  it("rejects a gate whose step cannot fail", () => {
    const text = HEALTHY.replace(VERDICT, "      - run: echo ok\n");
    expect(findingsOf(text).join("\n")).toContain("cannot fail");
  });

  it("rejects a gate that exits without reading what it waited for", () => {
    const text = HEALTHY.replace("          NEEDS: ${{ toJSON(needs) }}\n", "");
    expect(findingsOf(text).join("\n")).toContain("cannot fail");
  });

  // A job cancelled before any runner took it reaches `needs` with a result that is neither
  // `failure` nor `cancelled`, so a verdict behind a condition naming those two is skipped.
  it("rejects a verdict behind a step condition", () => {
    const text = HEALTHY.replace(
      "      - name: fail unless every job passed\n",
      "      - name: fail unless every job passed\n        if: contains(needs.*.result, 'failure')\n",
    );
    const found = findingsOf(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("carries `if: contains(needs.*.result, 'failure')`");
  });

  // The step's script reads its own `env:` and nothing of another step's.
  describe("a variable of the verdict written on another step", () => {
    const later = (line) => `      - name: later\n        env:\n${line}        run: echo later\n`;
    const moved = (text, line) => text.replace(line, "").replace("  work:\n", `${later(line)}  work:\n`);

    it("rejects `NEEDS` handed to another step", () => {
      const found = findingsOf(moved(HEALTHY, "          NEEDS: ${{ toJSON(needs) }}\n"));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("cannot fail");
    });

    it("rejects a `NEEDS` that is not the whole of what the gate waited for", () => {
      const text = HEALTHY.replace("NEEDS: ${{ toJSON(needs) }}", "NEEDS: ${{ toJSON(needs.work) }}");
      expect(findingsOf(text).join("\n")).toContain("cannot fail");
    });

    it("rejects `JOBS` handed to another step", () => {
      const found = findingsOf(moved(HEALTHY, "          JOBS: work\n"));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("judges `JOBS: ` and the gate waits for `needs: work`");
    });
  });

  describe("the lists a gate's verdict walks", () => {
    const TWO = HEALTHY.replace("    needs: [work]\n", "    needs: [work, more]\n").replace(
      "          JOBS: work\n",
      "          JOBS: work more\n",
    );
    const more = (keys) =>
      `  more:\n${keys}    runs-on: ubuntu-latest\n    timeout-minutes: 5\n${RAN}      - run: echo more\n`;

    it("accepts a second job the gate both waits for and judges", () => {
      expect(findingsOf(TWO + more(""))).toEqual([]);
    });

    it("accepts the jobs in another order than `needs:` names them", () => {
      expect(findingsOf(TWO.replace("          JOBS: work more\n", "          JOBS: more work\n") + more(""))).toEqual(
        [],
      );
    });

    it("rejects a job the gate waits for and does not judge", () => {
      const found = findingsOf(TWO.replace("          JOBS: work more\n", "          JOBS: work\n") + more(""));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("judges `JOBS: work` and the gate waits for `needs: work more`");
    });

    it("rejects a job named twice in place of one the gate waits for", () => {
      const found = findingsOf(TWO.replace("          JOBS: work more\n", "          JOBS: work work\n") + more(""));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("judges `JOBS: work work` and the gate waits for `needs: work more`");
    });

    it("rejects a job named twice beside every job the gate waits for", () => {
      const found = findingsOf(
        TWO.replace("          JOBS: work more\n", "          JOBS: work more more\n") + more(""),
      );
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("judges `JOBS: work more more`");
    });

    it("rejects a verdict with no list of jobs", () => {
      const found = findingsOf(HEALTHY.replace("          JOBS: work\n", ""));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("judges `JOBS: ` and the gate waits for `needs: work`");
    });

    // Three jobs, two of which the workflow may leave out on `work`'s answer `go`.
    const ANSWERS = "      ran: ${{ steps.ran.outputs.ran }}\n";
    const THREE = TWO.replace("    needs: [work, more]\n", "    needs: [work, more, last]\n")
      .replace(
        "          JOBS: work more\n",
        "          JOBS: work more last\n          SKIPS: more=go last=go\n          SWITCHES: ${{ toJSON(needs.work.outputs) }}\n",
      )
      .replace(
        ANSWERS,
        `${ANSWERS}      go: \${{ steps.ran.outputs.ran }}\n      stop: \${{ steps.ran.outputs.ran }}\n`,
      );
    const leftOut = (cond = "needs.work.outputs.go == 'true'") => `    needs: work\n    if: ${cond}\n`;
    const jobs = more(leftOut()) + more(leftOut()).replace("  more:\n", "  last:\n");
    /** `more` left out on `cond`, `last` on the answer `go`. */
    const jobsWith = (cond) => more(leftOut(cond)) + more(leftOut()).replace("  more:\n", "  last:\n");
    const only = (text, part) => {
      const found = findingsOf(text);
      expect(found).toHaveLength(1);
      expect(found[0]).toContain(part);
    };

    it("accepts a skip for the jobs that carry a condition", () => {
      expect(findingsOf(THREE + jobs)).toEqual([]);
    });

    it("accepts the skips in another order", () => {
      expect(findingsOf(THREE.replace("SKIPS: more=go last=go\n", "SKIPS: last=go more=go\n") + jobs)).toEqual([]);
    });

    it("rejects a conditional job whose skip the gate does not accept", () => {
      only(
        THREE.replace("SKIPS: more=go last=go\n", "SKIPS: more=go\n") + jobs,
        "accepts a skip for `SKIPS: more=go`, and the jobs the gate waits for that carry an `if:` are `more last`",
      );
    });

    it("rejects a conditional job named twice in place of another", () => {
      only(
        THREE.replace("SKIPS: more=go last=go\n", "SKIPS: more=go more=go\n") + jobs,
        "accepts a skip for `SKIPS: more=go more=go`",
      );
    });

    it("rejects a skip accepted for a job with no condition", () => {
      only(
        THREE.replace("SKIPS: more=go last=go\n", "SKIPS: work=go more=go last=go\n") + jobs,
        "accepts a skip for `SKIPS: work=go more=go last=go`",
      );
    });

    it("rejects `SKIPS` handed to another step", () => {
      const text = THREE.replace("          SKIPS: more=go last=go\n", "").replace(
        "  work:\n",
        "      - name: later\n        env:\n          SKIPS: more=go last=go\n        run: echo later\n  work:\n",
      );
      only(text + jobs, "accepts a skip for `SKIPS: `");
    });

    // The script reads no answer for an entry without one, so a skip by design fails the gate.
    it.each(["more last", "more= last=go", "more=go=go last=go"])("rejects the entries `%s`", (entries) => {
      const found = findingsOf(THREE.replace("SKIPS: more=go last=go\n", `SKIPS: ${entries}\n`) + jobs).join("\n");
      expect(found).toContain("each entry has to be `<job>=<answer>`");
    });

    describe("the answer each skip is accepted on", () => {
      // The gate accepted a skip of `more` on the answer `stop` while `more` ran on `go`: a run
      // that answered `go=false stop=true` left `more` out and failed the gate, and one that
      // answered `go=true stop=false` ran it, which hides the mismatch until the day the two
      // answers part.
      it("rejects a job left out on another answer than its entry names", () => {
        only(
          THREE.replace("SKIPS: more=go last=go\n", "SKIPS: more=stop last=go\n") + jobs,
          "`more` is left out on `if: needs.work.outputs.go == 'true'`, and gate `gate` accepts its skip on `work`'s answer `stop`",
        );
      });

      it("accepts a job run unless its answer is false", () => {
        expect(findingsOf(THREE + jobsWith("needs.work.outputs.go != 'false'"))).toEqual([]);
      });

      it("accepts the condition in an expression and the answer in the index form", () => {
        expect(findingsOf(THREE + jobsWith("${{ needs['work'].outputs.go == 'true' }}"))).toEqual([]);
      });

      it.each([
        ["read from another job", "needs.other.outputs.go == 'true'"],
        ["turned over", "needs.work.outputs.go == 'false'"],
        ["joined with another term", "needs.work.outputs.go == 'true' && github.event_name == 'push'"],
        ["of another answer", "needs.work.outputs.stop == 'true'"],
        ["that reads no answer", "always()"],
      ])("rejects a condition %s", (_, cond) => {
        only(THREE + jobsWith(cond), "`more` is left out on");
      });

      it("rejects an answer the deciding job does not declare", () => {
        only(
          THREE.replace("SKIPS: more=go last=go\n", "SKIPS: more=gone last=go\n") +
            jobsWith("needs.work.outputs.gone == 'true'"),
          "leaves `more` out on `work`'s answer `gone`, and `work` declares no such output",
        );
      });
    });

    describe("the answers a skip is accepted on", () => {
      const SWITCHES = "          SWITCHES: ${{ toJSON(needs.work.outputs) }}\n";

      it("accepts the outputs read with the index form", () => {
        const text = THREE.replace(SWITCHES, "          SWITCHES: ${{ toJSON(needs['work'].outputs) }}\n");
        expect(findingsOf(text + jobs)).toEqual([]);
      });

      it("rejects a verdict that is handed no answers", () => {
        only(THREE.replace(SWITCHES, "") + jobs, "carries `SWITCHES: `");
      });

      it("rejects answers handed to another step", () => {
        const text = THREE.replace(SWITCHES, "").replace(
          "  work:\n",
          `      - name: later\n        env:\n${SWITCHES}        run: echo later\n  work:\n`,
        );
        only(text + jobs, "carries `SWITCHES: `");
      });

      it("rejects answers read from a job the gate does not wait for", () => {
        only(
          THREE.replace(SWITCHES, "          SWITCHES: ${{ toJSON(needs.other.outputs) }}\n") + jobs,
          "carries `SWITCHES: ${{ toJSON(needs.other.outputs) }}`",
        );
      });

      it("rejects one output in place of them all", () => {
        only(
          THREE.replace(SWITCHES, "          SWITCHES: ${{ needs.work.outputs.go }}\n") + jobs,
          "carries `SWITCHES: ${{ needs.work.outputs.go }}`",
        );
      });

      it("rejects answers that are not the outputs of a job", () => {
        only(THREE.replace(SWITCHES, "          SWITCHES: false\n") + jobs, "carries `SWITCHES: false`");
      });

      it("rejects the outputs of another job than the one the conditions read", () => {
        const found = findingsOf(
          THREE.replace(SWITCHES, "          SWITCHES: ${{ toJSON(needs.more.outputs) }}\n") + jobs,
        ).join("\n");
        expect(found).toContain("accepts its skip on `more`'s answer `go`");
      });
    });
  });

  describe("the output a gated job proves its run with", () => {
    const only = (text, part) => {
      const found = findingsOf(text);
      expect(found).toHaveLength(1);
      expect(found[0]).toContain(part);
    };

    it("rejects a gated job with no `ran` output", () => {
      only(
        HEALTHY.replace("    outputs:\n      ran: ${{ steps.ran.outputs.ran }}\n", ""),
        "`work` declares no `ran` output",
      );
    });

    it("rejects a `ran` that is not read from a step", () => {
      only(
        HEALTHY.replace("      ran: ${{ steps.ran.outputs.ran }}\n", "      ran: true\n"),
        "`work` declares no `ran` output",
      );
    });

    it("rejects a `ran` read from a step the job does not have", () => {
      only(
        HEALTHY.replace("      - id: ran\n", "      - id: other\n"),
        "reads `ran` from a step `ran` it does not have",
      );
    });

    it("rejects a `ran` written behind a condition", () => {
      only(
        HEALTHY.replace("      - id: ran\n", "      - id: ran\n        if: github.event_name == 'push'\n"),
        "writes `ran` in a step that carries `if:`",
      );
    });

    it("rejects a step that writes something else", () => {
      only(HEALTHY.replace('echo "ran=true"', 'echo "ran=false"'), "does not write `ran=true` to `$GITHUB_OUTPUT`");
    });

    it("rejects a gated call to a reusable workflow", () => {
      const text = HEALTHY.replace(/ {2}work:\n[\s\S]*$/, "  work:\n    uses: ./.github/workflows/b.yml\n");
      only(text, "`work` calls a reusable workflow");
    });
  });

  // Rule 8. An entry GitHub never finds a runner for is cancelled without making the matrix
  // job's aggregate `cancelled` while another entry passes, so a gated job whose entries are
  // different platforms passes the gate with one platform unrun. Shards on one image are not
  // refused.
  it.each([
    ["${{ matrix.os }}", "os: [macos-26, windows-latest]"],
    ["${{ matrix.runner }}", "runner: [ubuntu-latest, windows-latest]"],
  ])("refuses a gated job whose runner comes from its matrix: runs-on: %s", (runsOn, axis) => {
    const text = HEALTHY.replace(
      "  work:\n    runs-on: ubuntu-latest\n",
      `  work:\n    runs-on: ${runsOn}\n    strategy:\n      fail-fast: false\n      matrix:\n        ${axis}\n`,
    );
    expect(findingsOf(text).join("\n")).toContain("takes its runner from its matrix");
  });

  // The same runner choice in the other spellings YAML and the expression syntax allow.
  it.each([
    [
      "bracket access",
      "    runs-on: ${{ matrix['os'] }}\n    strategy:\n      matrix:\n        os: [macos-26, windows-latest]\n",
    ],
    [
      "a block list",
      '    runs-on:\n      - "${{ matrix.os }}"\n    strategy:\n      matrix:\n        os: [macos-26, windows-latest]\n',
    ],
    [
      "a folded string",
      "    runs-on: >-\n      ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [macos-26, windows-latest]\n",
    ],
    [
      "an inline strategy",
      "    runs-on: ${{ matrix.os }}\n    strategy: { fail-fast: false, matrix: { os: [macos-26, windows-latest] } }\n",
    ],
    [
      "an inline strategy with a quoted key",
      '    runs-on: ${{ matrix.os }}\n    strategy: {"fail-fast": false, "matrix": {"os": ["macos-26", "windows-latest"]}}\n',
    ],
    [
      "a runner built by format()",
      "    runs-on: ${{ format('{0}-{1}', matrix.family, matrix.image) }}\n    strategy:\n      matrix:\n        family: [macos, windows]\n        image: [latest]\n",
    ],
    [
      "a single-quoted scalar",
      "    runs-on: '${{ matrix.os }}'\n    strategy:\n      matrix:\n        os: [macos-26, windows-latest]\n",
    ],
  ])("refuses a gated job whose runner comes from its matrix, written as %s", (_form, keys) => {
    const text = HEALTHY.replace("  work:\n    runs-on: ubuntu-latest\n", `  work:\n${keys}`);
    expect(findingsOf(text).join("\n")).toContain("takes its runner from its matrix");
  });

  // A string literal that merely spells `matrix.` picks no runner from the matrix.
  it("accepts a runner whose expression only quotes the word matrix", () => {
    const text = HEALTHY.replace(
      "  work:\n    runs-on: ubuntu-latest\n",
      "  work:\n    runs-on: ${{ format('{0}', 'matrix.os') && 'ubuntu-latest' }}\n    strategy:\n      matrix:\n        shard: [1, 2]\n",
    );
    expect(findingsOf(text)).toEqual([]);
  });

  // A gate outside the required contexts — release.yml's `release-gate`, which says whether a
  // tag got a draft with installers — is held the same way, in a workflow no pull request runs.
  const tagged = (gateIf) => `name: R
on:
  push:
    tags: ["v*"]
jobs:
  build:
    runs-on: \${{ matrix.platform }}
    timeout-minutes: 5
    strategy:
      fail-fast: false
      matrix:
        platform: [macos-26, windows-latest]
    steps:
      - run: echo build
  release-gate:
    needs: [build]
${gateIf}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - if: needs.build.result != 'success'
        run: exit 1
`;
  const withTagged = (gateIf) =>
    inspect({
      workflowSources: [
        { path: ".github/workflows/a.yml", text: HEALTHY },
        { path: ".github/workflows/r.yml", text: tagged(gateIf) },
      ],
      manifestSource: MANIFEST,
    }).findings;

  it("refuses a platform matrix behind an always() gate in any workflow", () => {
    expect(withTagged("    if: >-\n      always() && github.ref_type == 'tag'").join("\n")).toContain(
      "r.yml (release-gate): `build` takes its runner from its matrix",
    );
  });

  it("leaves a job that only waits, without always(), to its implicit success()", () => {
    expect(withTagged("    if: github.ref_type == 'tag'")).toEqual([]);
  });

  it("accepts a gated matrix of shards on one runner", () => {
    const text = HEALTHY.replace(
      "  work:\n    runs-on: ubuntu-latest\n",
      "  work:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [1, 2, 3]\n",
    );
    expect(findingsOf(text)).toEqual([]);
  });

  it("reports a required context no workflow reports", () => {
    const text = HEALTHY.replace("  gate:\n", "  renamed:\n");
    expect(findingsOf(text).join("\n")).toContain("no pull-request workflow reports it");
  });

  // The check-run name is the job's `name:` when it has one, which is what the ruleset
  // matches on — a job id that matches the manifest is not enough.
  it("follows a job's `name:` to the context it actually reports", () => {
    const text = HEALTHY.replace("  gate:\n", "  gate:\n    name: Gate\n");
    expect(findingsOf(text).join("\n")).toContain("no pull-request workflow reports it");
  });

  it("reports a file it cannot read as `on:` + `jobs:`", () => {
    expect(findingsOf("name: A\non:\n  pull_request:\n").join("\n")).toContain("could not be read");
  });

  it("reports an empty workflow directory rather than passing over it", () => {
    const { findings } = inspect({ workflowSources: [], manifestSource: MANIFEST });
    expect(findings.join("\n")).toContain("no workflow files found");
  });
});

// The reader resolves no anchor, alias or merge key, so a value reached through one would be
// judged by another rule than the same value written out; the workflows may use none.
describe("anchors and aliases", () => {
  const work = "  work:\n    runs-on: ubuntu-latest\n";
  it.each([
    ["an anchored scalar and its alias", "  work:\n    name: &platform ${{ matrix.os }}\n    runs-on: *platform\n"],
    ["an anchored block", "  work:\n    runs-on: ubuntu-latest\n    env: &env\n      A: '1'\n"],
    ["a merge key", "  work:\n    runs-on: ubuntu-latest\n    env:\n      <<: *env\n"],
    ["an alias in a flow list", "  work:\n    runs-on: ubuntu-latest\n    needs: [gate, *other]\n"],
    ["an alias as a list item", "  work:\n    runs-on: ubuntu-latest\n    needs:\n      - *other\n"],
  ])("refuses %s", (_case, job) => {
    expect(findingsOf(HEALTHY.replace(work, job)).join("\n")).toContain("YAML anchor, alias or merge key");
  });

  it.each([
    ["a glob in a quoted string", "  work:\n    runs-on: ubuntu-latest\n    env:\n      GLOB: '**/*.md'\n"],
    [
      "a script line in a block scalar",
      "  work:\n    runs-on: ubuntu-latest\n    env:\n      S: |\n        ls *.txt\n        x: *y &z\n",
    ],
    [
      "`*` inside an expression",
      "  work:\n    runs-on: ubuntu-latest\n    env:\n      R: ${{ contains(needs.*.result, 'failure') }}\n",
    ],
    ["a glob in a flow list", "  work:\n    runs-on: ubuntu-latest\n    env:\n      P: [docs/**, src/*.ts]\n"],
  ])("accepts %s", (_case, job) => {
    expect(findingsOf(HEALTHY.replace(work, job))).toEqual([]);
  });
});

// The style where a sequence item sits at its key's own column is valid YAML and common in
// action READMEs. Reading it wrongly did not fail to read the file — it produced a
// confident false diagnosis, and false findings on a required context block the merge.
describe("sequence items at their key's own column", () => {
  const LEVEL_INDENTED = `name: A
on:
  pull_request:
jobs:
  gate:
    needs:
    - work
    if: always()
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
    - name: fail unless every job passed
      env:
        NEEDS: \${{ toJSON(needs) }}
        JOBS: work
      run: |
        exit 1
  work:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      ran: \${{ steps.ran.outputs.ran }}
    steps:
    - id: ran
      run: echo "ran=true" >> "$GITHUB_OUTPUT"
    - run: echo work
`;

  it("does not let a step's keys become the job's", () => {
    expect(findingsOf(LEVEL_INDENTED)).toEqual([]);
  });

  it("still catches a gate that cannot fail in that style", () => {
    const text = LEVEL_INDENTED.replace(
      "    - name: fail unless every job passed\n      env:\n        NEEDS: ${{ toJSON(needs) }}\n        JOBS: work\n      run: |\n        exit 1\n",
      "    - run: echo ok\n",
    );
    expect(findingsOf(text).join("\n")).toContain("cannot fail");
  });
});

describe("the manifest", () => {
  it("rejects a third-party context, which no job can report", () => {
    const manifest = JSON.stringify({ integration_id: 15368, contexts: ["gate", "codecov/patch"] });
    expect(findingsOf(HEALTHY, { manifest }).join("\n")).toContain("third-party check");
  });

  it("rejects a missing integration_id", () => {
    const manifest = JSON.stringify({ contexts: ["gate"] });
    expect(findingsOf(HEALTHY, { manifest }).join("\n")).toContain("`integration_id` is missing");
  });

  it("rejects an empty list rather than checking nothing", () => {
    expect(
      findingsOf(HEALTHY, { manifest: JSON.stringify({ integration_id: 15368, contexts: [] }) }).join("\n"),
    ).toContain("nothing would be checked");
  });

  it("reports a missing file and unreadable JSON", () => {
    expect(findingsOf(HEALTHY, { manifest: null }).join("\n")).toContain("no source of truth");
    expect(findingsOf(HEALTHY, { manifest: "{oops" }).join("\n")).toContain("not readable JSON");
  });
});

// The other half of the arrangement: what the live ruleset says. No token available to CI
// can read a ruleset, so this half only ever runs from `--ruleset` — which is exactly why
// its judgement needs pinning here, where it costs nothing to run.
describe("the live ruleset, compared with the manifest", () => {
  const ruleset = (checks, refName = { include: ["~DEFAULT_BRANCH"], exclude: [] }) => ({
    repo: "owner/repo",
    defaultBranch: "main",
    details: [
      {
        name: "main",
        conditions: { ref_name: refName },
        rules: [{ type: "required_status_checks", parameters: { required_status_checks: checks } }],
      },
    ],
  });
  const compare = (rulesetValue) =>
    inspect({
      workflowSources: [{ path: ".github/workflows/a.yml", text: HEALTHY }],
      manifestSource: MANIFEST,
      ruleset: rulesetValue,
    }).findings.join("\n");

  it("passes a ruleset that matches the manifest", () => {
    expect(compare(ruleset([{ context: "gate", integration_id: 15368 }]))).toBe("");
  });

  it("reports a context pinned to another app, which nothing here can satisfy", () => {
    expect(compare(ruleset([{ context: "gate", integration_id: 99999 }]))).toContain("can never be satisfied");
  });

  it("reports a context pinned to no app, which anything can satisfy", () => {
    expect(compare(ruleset([{ context: "gate" }]))).toContain("from any provider");
  });

  it("reports a context the manifest does not list, and one it lists that the ruleset omits", () => {
    expect(
      compare(
        ruleset([
          { context: "gate", integration_id: 15368 },
          { context: "other", integration_id: 15368 },
        ]),
      ),
    ).toContain("does not list");
    expect(compare(ruleset([]))).toContain("does not require `gate`");
  });

  it("reports a ruleset that requires everything on some other branch", () => {
    const elsewhere = ruleset([{ context: "gate", integration_id: 15368 }], {
      include: ["refs/heads/release/*"],
      exclude: [],
    });
    expect(compare(elsewhere)).toContain("does not govern main");
  });

  // The exclude side is where a pattern read as a plain string reports a governed branch
  // that is in fact exempt.
  it("applies an exclude PATTERN, not just an exact ref", () => {
    const excluded = ruleset([{ context: "gate", integration_id: 15368 }], {
      include: ["~ALL"],
      exclude: ["refs/heads/ma*"],
    });
    expect(compare(excluded)).toContain("does not govern main");
  });

  it("does not treat a class that cannot match the separator as an exclusion", () => {
    const notExcluded = ruleset([{ context: "gate", integration_id: 15368 }], {
      include: ["~ALL"],
      exclude: ["refs/heads/mai[/]n"],
    });
    expect(compare(notExcluded)).toBe("");
  });

  it("names a pattern it will not guess at rather than answering", () => {
    const undecidable = ruleset([{ context: "gate", integration_id: 15368 }], {
      include: ["~ALL"],
      exclude: ["refs/heads/m[^x]in"],
    });
    expect(compare(undecidable)).toContain("will not guess at");
  });

  it("reports a ruleset with no required status checks at all", () => {
    const none = { repo: "owner/repo", defaultBranch: "main", details: [{ name: "main", rules: [] }] };
    expect(compare(none)).toContain("no active branch ruleset requires any status check");
  });
});

// GitHub matches a ruleset's ref patterns with Ruby's File.fnmatch under FNM_PATHNAME and
// without backslash quoting. Every expectation below except the two `~` rows (`~ALL` and
// `~DEFAULT_BRANCH`, which are GitHub's own tokens rather than patterns) was measured
// against Ruby, and the differential test at the foot of this file re-measures them
// wherever ruby exists — the table alone would only pin whatever the implementation
// happened to do on the day.
const PATTERNS = [
  ["~ALL", "refs/heads/main", true],
  ["~DEFAULT_BRANCH", "refs/heads/main", true],
  ["refs/heads/main", "refs/heads/main", true],
  ["refs/heads/ma*", "refs/heads/main", true],
  ["refs/heads/*", "refs/heads/main", true],
  ["refs/heads/*", "refs/heads/release/v1", false],
  ["refs/heads/release/*", "refs/heads/release/v1", true],
  ["refs/*", "refs/heads/main", false],
  ["refs/heads/ma?n", "refs/heads/main", true],
  ["refs/heads/ma*n", "refs/heads/main", true],
  ["refs/heads/mai", "refs/heads/main", false],
  ["refs/tags/main", "refs/heads/main", false],
  ["refs/heads/*/*", "refs/heads/main", false],
  // `**` is recursive only as a whole path segment followed by `/`
  ["refs/heads/**/*", "refs/heads/main", true],
  ["refs/heads/**/*", "refs/heads/a/b/c", true],
  ["refs/**/*", "refs/heads", true],
  ["refs/heads/**", "refs/heads/main", true],
  ["refs/heads/**", "refs/heads/a/b", false],
  ["refs/heads/qa**/**/*", "refs/heads/qa/foo", true],
  ["refs/heads/qa**/**/*", "refs/heads/qa/bar/foo", true],
  ["qa/*", "qa/foo/bar", false],
  ["qa/**/*", "qa/foo/bar/hello", true],
  // a class does not match the separator either
  ["refs/heads/m[ab]in", "refs/heads/main", true],
  ["refs/heads/m[!x]in", "refs/heads/main", true],
  ["refs/heads/m[!a]in", "refs/heads/main", false],
  ["refs/heads/[a-z]ain", "refs/heads/main", true],
  ["refs/heads/main[/]extra", "refs/heads/main/extra", false],
  ["refs/heads/m[!/]in", "refs/heads/m/in", false],
  // an unterminated bracket is NOT a literal bracket
  ["refs/heads/[unterminated", "refs/heads/[unterminated", false],
  // one character, not one UTF-16 unit
  ["release-?", "release-\u{1F680}", true],
  ["refs/heads/?", "refs/heads/x", true],
  ["refs/heads/?", "refs/heads/xy", false],
  // a backslash is a literal backslash, and extglob is off
  ["refs/heads/ma\\*", "refs/heads/main", false],
  ["refs/heads/ma\\*", "refs/heads/ma*", false],
  ["refs/heads/ma\\*", "refs/heads/ma\\anything", true],
  ["refs/heads/+(main)", "refs/heads/main", false],
  ["refs/heads/+(main)", "refs/heads/+(main)", true],
];

describe("ref patterns, as GitHub matches them", () => {
  it.each(PATTERNS)("%s vs %s", (pattern, ref, expected) => {
    expect(refMatches(pattern, ref)).toBe(expected);
  });

  it("refuses a `[^…]` complement, which GitHub documents as unsupported", () => {
    expect(() => refMatches("refs/heads/m[^x]in", "refs/heads/main")).toThrow(PatternError);
  });

  it.each(["[]]x", "[]x", "[]a]x", "[!]x", "[!]]x"])("refuses %s, a class that opens with a bracket", (pattern) => {
    expect(() => refMatches(`refs/heads/${pattern}`, "refs/heads/main")).toThrow(PatternError);
  });
});

// The table above is a copy of Ruby's answers, and a copy can drift from what it copied.
// Where ruby exists — this machine, and the ubuntu runner ci.yml uses — ask it directly.
// Skipped elsewhere, and the skip is named rather than silent.
const ruby = spawnSync("ruby", ["-e", "puts 1"], { encoding: "utf8" });
const rubyAvailable = !ruby.error && ruby.status === 0;

describe.skipIf(!rubyAvailable)("ref patterns, differentially against File.fnmatch", () => {
  it("agrees with Ruby on every case in the table", () => {
    const script = `
      require "json"
      flags = File::FNM_PATHNAME | File::FNM_NOESCAPE
      puts JSON.generate(JSON.parse(STDIN.read).map { |p, r| File.fnmatch?(p, r, flags) })
    `;
    const pairs = PATTERNS.filter(([pattern]) => !pattern.startsWith("~")).map(([pattern, ref]) => [pattern, ref]);
    const out = spawnSync("ruby", ["-E", "UTF-8", "-e", script], { input: JSON.stringify(pairs), encoding: "utf8" });
    expect(out.status, out.stderr).toBe(0);
    const oracle = JSON.parse(out.stdout);
    const mine = pairs.map(([pattern, ref]) => refMatches(pattern, ref));
    // Compared as a list of labelled rows so a failure names the pattern, not an index.
    const label = (values) => pairs.map(([p, r], i) => `${p} vs ${r} -> ${values[i]}`);
    expect(label(mine)).toEqual(label(oracle));
  });
});

if (!rubyAvailable) {
  // Not a warning to be scrolled past: this suite's strongest assertion did not run.
  console.warn(
    "check-merge-gates: ruby is absent, so the fnmatch differential did not run — the table alone was checked",
  );
}

// A precondition one job declares is a precondition of the chain beneath it. This rule runs
// over every workflow, not only the ones a required context lives in, so its fixture carries
// no pull-request trigger at all — which is the case that produced it. `if:` is written as a
// folded block scalar, also on purpose: a node's VALUE for `if: >-` is the indicator alone,
// so a rule that read the value would find no terms in the very shape that produced this.
// A workflow that reads a pull request's own fields is deciding on text that can change
// with no commit behind it. The default event types carry none of those changes, and they
// do not all arrive under ONE type either: the body and the title move under `edited`,
// while a label added or removed is `labeled` / `unlabeled` and raises no `edited` at all.
// The rule is about the CONSUMPTION rather than about any one workflow, so the next check
// that reads one of these inherits it.
describe("a workflow that reads a pull request's own fields", () => {
  const reading = (field) =>
    HEALTHY.replace(
      "      - run: echo work\n",
      `      - env:\n          V: \${{ github.event.pull_request.${field} }}\n        run: node scripts/check.mjs\n`,
    );
  const withTypes = (text, types) => text.replace("  pull_request:\n", `  pull_request:\n    types: [${types}]\n`);
  const DEFAULTS = "opened, synchronize, reopened";

  it.each(["body", "title"])("refuses %s without the edited type, and passes with it", (field) => {
    expect(findingsOf(reading(field)).join("\n")).toContain("edited");
    expect(findingsOf(withTypes(reading(field), `${DEFAULTS}, edited`))).toEqual([]);
  });

  // The defect this pair exists for: labels do NOT move under `edited`, so a workflow
  // reading them and subscribing to `edited` alone re-runs for every change except its own.
  it("refuses labels subscribed only to the edited type", () => {
    const text = withTypes(reading("labels"), `${DEFAULTS}, edited`);
    const said = findingsOf(text).join("\n");
    expect(said).toContain("labeled");
    expect(said).toContain("unlabeled");
  });

  it("passes labels once both of their own types are there", () => {
    expect(findingsOf(withTypes(reading("labels"), `${DEFAULTS}, labeled, unlabeled`))).toEqual([]);
  });

  it.each([
    ["labeled", `${DEFAULTS}, unlabeled`],
    ["unlabeled", `${DEFAULTS}, labeled`],
  ])("refuses labels with %s missing, naming the one that is gone", (missing, types) => {
    const said = findingsOf(withTypes(reading("labels"), types)).join("\n");
    expect(said).toContain(`is missing ${missing}`);
  });

  // One workflow can read the body in one step and the labels in another, and what those
  // two need are different sets — so the reference that comes first must not answer for
  // the rest.
  it("asks for each field a workflow reads, not only the first", () => {
    const both = reading("body").replace(
      "        run: node scripts/check.mjs\n",
      "        run: node scripts/check.mjs\n      - env:\n          L: ${{ github.event.pull_request.labels }}\n        run: node scripts/labels.mjs\n",
    );
    const said = findingsOf(withTypes(both, `${DEFAULTS}, edited`)).join("\n");
    expect(said).toContain("labels");
    expect(said).not.toContain("`github.event.pull_request.body`");
    expect(findingsOf(withTypes(both, `${DEFAULTS}, edited, labeled, unlabeled`))).toEqual([]);
  });

  // `a.b` and `a['b']` are the same access in an expression, and a path mixes them freely.
  // Read as one spelling, the rule was silent on the other three — so a workflow written
  // the index way inherited nothing, which is the contract this rule exists to carry.
  it.each([
    ["index, single quotes", (f) => `github.event.pull_request['${f}']`],
    ["index, double quotes", (f) => `github.event.pull_request["${f}"]`],
    ["mixed, on an earlier hop", (f) => `github['event'].pull_request.${f}`],
    ["mixed, on two hops", (f) => `github.event["pull_request"].${f}`],
  ])("reads a field written by %s", (_name, spell) => {
    for (const field of Object.keys({ body: 0, title: 0, labels: 0 })) {
      const text = HEALTHY.replace(
        "      - run: echo work\n",
        `      - env:\n          V: \${{ ${spell(field)} }}\n        run: node scripts/check.mjs\n`,
      );
      expect(findingsOf(text).join("\n")).toContain(field);
    }
  });

  // And the same spelling passes once the types are right, so what the rule reads is the
  // access rather than the punctuation around it.
  it("passes an index-written field whose own types are subscribed", () => {
    const text = withTypes(
      HEALTHY.replace(
        "      - run: echo work\n",
        "      - env:\n          V: ${{ github.event.pull_request['labels'] }}\n        run: node scripts/check.mjs\n",
      ),
      `${DEFAULTS}, labeled, unlabeled`,
    );
    expect(findingsOf(text)).toEqual([]);
  });

  // The rule must not fire on every workflow that lacks `types:`, which is all of them:
  // what makes the subscription necessary is reading something the event carries.
  it("says nothing about a workflow that reads no part of the pull request", () => {
    expect(findingsOf(HEALTHY)).toEqual([]);
  });
});

describe("a precondition declared by a consumer", () => {
  const chain = (draftNeeds, bundleIf) => `name: R
on:
  push:
    tags:
      - 'v*'
jobs:
  notice:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo notice
  draft:
    needs: ${draftNeeds}
    if: needs.check.outputs.ok == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo draft
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo check
  bundle:
    needs: [check, draft, notice]
    if: >-
      ${bundleIf}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo bundle
`;

  const REQUIRES_NOTICE = "!cancelled() && needs.check.result == 'success' && needs.notice.result == 'success'";
  // The fixture's own manifest context is reported missing every time, since nothing here
  // triggers on a pull request. That is the manifest rule doing its job; this block is about
  // the chain rule's findings.
  const chainFindings = (text) => findingsOf(text).filter((f) => /runs ahead of/.test(f));

  it("rejects a job that runs ahead of one requiring what it does not wait for", () => {
    const findings = chainFindings(chain("check", REQUIRES_NOTICE)).join("\n");
    expect(findings).toContain("runs ahead of `bundle`");
    expect(findings).toContain("Add `notice` to `draft`'s `needs:`");
  });

  it("accepts it once the chain carries the precondition", () => {
    expect(chainFindings(chain("[check, notice]", REQUIRES_NOTICE))).toEqual([]);
  });

  // `(A == 'success' || A == 'skipped')` says the opposite of a requirement about A. Read as
  // one it would make every job vacuously satisfy the rule, so the pair below is what says
  // the reader distinguishes them: the same term fires at the top level and not inside.
  it("does not read a disjunction as a requirement, and does read the same term outside one", () => {
    const inside = "!cancelled() && (needs.notice.result == 'success' || needs.notice.result == 'skipped')";
    expect(chainFindings(chain("check", inside))).toEqual([]);
    const outside = "!cancelled() && needs.notice.result == 'success'";
    expect(chainFindings(chain("check", outside)).join("\n")).toContain("Add `notice` to `draft`'s `needs:`");
  });

  // Parentheses are a legal grouping, so a requirement wearing them is still one. Reading
  // only the bare shape lost the requirement AND, with it, put a job the condition does
  // require into the "not required" set — which fired on a chain that was correct.
  const alsoCheck = (term) => `!cancelled() && needs.check.result == 'success' && ${term}`;
  it.each([
    ["redundant parentheses", alsoCheck("(needs.notice.result == 'success')")],
    ["two layers of them", alsoCheck("((needs.notice.result == 'success'))")],
    ["the bracket accessor", alsoCheck("needs['notice'].result == 'success'")],
  ])("reads a requirement written with %s", (_name, cond) => {
    expect(chainFindings(chain("check", cond)).join("\n")).toContain("Add `notice` to `draft`'s `needs:`");
    expect(chainFindings(chain("[check, notice]", cond))).toEqual([]);
  });

  // A disjunction requires what EVERY branch that can hold requires. Treating a top-level
  // `||` as "requires nothing" was wrong in the direction that matters: `X || false` is
  // `X`, and a group repeating the same term in every branch requires it too.
  it("requires nothing when one branch requires nothing", () => {
    expect(chainFindings(chain("check", "needs.notice.result == 'success' || always()"))).toEqual([]);
  });

  const BOTH = "needs.check.result == 'success' && needs.notice.result == 'success'";
  it.each([
    ["a branch that can never hold", `(${BOTH}) || false`],
    ["branches that agree", `(${BOTH}) || (!cancelled() && ${BOTH})`],
    [
      "a parenthesised group whose branches agree",
      alsoCheck("((always() && needs.notice.result == 'success') || (needs.notice.result == 'success'))"),
    ],
  ])("still requires what survives %s", (_name, cond) => {
    expect(chainFindings(chain("check", cond)).join("\n")).toContain("Add `notice` to `draft`'s `needs:`");
    expect(chainFindings(chain("[check, notice]", cond))).toEqual([]);
  });

  // The one direction a reader must not take quietly: a term it cannot parse is a
  // requirement it may be dropping, and dropping one is how the rule stops firing.
  it("refuses a needs-result term it cannot read rather than dropping it", () => {
    const findings = findingsOf(chain("check", "!cancelled() && contains(needs.notice.result, 'success')"));
    expect(findings.join("\n")).toContain("in a form this checker will not read");
    expect(findings.filter((f) => /runs ahead of/.test(f))).toEqual([]);
  });

  // `!= 'success'` is the complement of a requirement, so it requires nothing — and it has
  // to be READ as nothing rather than refused, since the refusal above matches any term
  // naming a needs result and 'success'. Shown beside the mutation it is the good half of:
  // the same job asserted rather than negated, which requires it and makes the rule fire.
  it("reads `!= 'success'` as requiring nothing instead of refusing it", () => {
    const negated = findingsOf(chain("check", "always() && needs.notice.result != 'success'"));
    expect(negated.filter((f) => /will not read/.test(f))).toEqual([]);
    expect(negated.filter((f) => /runs ahead of/.test(f))).toEqual([]);
    const asserted = chainFindings(chain("check", "always() && needs.notice.result == 'success'"));
    expect(asserted.join("\n")).toContain("runs ahead of `bundle`");
  });
});

// A step that fetches from a host outside GitHub carries its own `timeout-minutes`, and a
// step using an action the checker does not classify is refused until it is classified.
// The lists are spelled out here rather than imported: a test deriving them the way the
// checker does cannot see the two drift together.
// Every job carries its own bound; a job that calls a reusable workflow has no key for one, and
// the jobs it calls are asked in their own file.
describe("every job carries a bound", () => {
  const workflow = (job) => `name: A
on:
  push:
jobs:
${job}`;
  const jobFindings = (job) => findingsOf(workflow(job)).filter((f) => /job `timeout-minutes`/.test(f));

  it("refuses a job with no `timeout-minutes`, and passes it with one", () => {
    const bare = "  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
    expect(jobFindings(bare)).toEqual([
      ".github/workflows/a.yml (build): carries no job `timeout-minutes` — a hung runner holds it, and every gate " +
        "waiting on it, for the six-hour default",
    ]);
    const bound = "  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: echo ok\n";
    expect(jobFindings(bound)).toEqual([]);
  });

  // A step's bound is not the job's.
  it("does not take a step's `timeout-minutes` for the job's", () => {
    const stepOnly =
      "  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n        timeout-minutes: 10\n";
    expect(jobFindings(stepOnly)).toHaveLength(1);
  });

  it("does not ask a job that calls a reusable workflow", () => {
    expect(jobFindings("  call:\n    uses: ./.github/workflows/b.yml\n")).toEqual([]);
  });
});

describe("external fetches carry a step bound", () => {
  const workflow = (steps) => `name: A
on:
  push:
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
${steps}`;
  const boundsIn = (text) => findingsOf(text).filter((f) => /timeout-minutes|does not classify|flow mapping/.test(f));
  const boundFindings = (steps) => boundsIn(workflow(steps));

  it.each([
    "pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413",
    "dtolnay/rust-toolchain@02cb101ec7c40f2c49e1d9714d64511d8e1b74de",
    "taiki-e/cache-cargo-install-action@9ee83daaa7b96a6fab930949ecf1122bba04a389",
    "tauri-apps/tauri-action@1deb371b0cd8bd54025b384f1cd735e725c4060f",
    "codecov/codecov-action@303a32d7a59b442fa8d48b6a1cc6825c09c847a5",
    "./.github/actions/install-browsers",
  ])("requires a step bound on `uses: %s`", (uses) => {
    const bare = boundFindings(`      - uses: ${uses}\n        with:\n          x: "1"\n`);
    expect(bare.join("\n")).toContain("carries no step `timeout-minutes`");
    expect(
      boundFindings(`      - uses: ${uses}\n        timeout-minutes: 5\n        with:\n          x: "1"\n`),
    ).toEqual([]);
  });

  it.each([
    ["pnpm install --frozen-lockfile", "`pnpm install`"],
    ["cargo about generate about.hbs -o THIRD_PARTY_LICENSES.html", "`cargo about generate`"],
    ["cargo test", "`cargo test`"],
    ["cargo build --release ${{ matrix.args }}", "`cargo build`"],
    ["pnpm tauri build --no-bundle ${{ matrix.args }}", "`tauri build`"],
    ["pnpm exec playwright install chromium", "`playwright install`"],
  ])("requires a step bound on `run: %s`", (command, named) => {
    const bare = boundFindings(`      - run: ${command}\n`);
    expect(bare.join("\n")).toContain(named);
    expect(boundFindings(`      - run: ${command}\n        timeout-minutes: 10\n`)).toEqual([]);
  });

  // The command inside a block script, behind the step's `name:` and with the bound written
  // after it, is the same step: the script is read whole and the bound is read wherever it
  // sits among the step's own keys.
  it("reads a fetch inside a block script and a bound written after it", () => {
    const bare = `      - name: build
        working-directory: src-tauri
        run: |
          echo start
          cargo build --release
`;
    expect(boundFindings(bare).join("\n")).toContain("`cargo build`");
    expect(boundFindings(`${bare}        timeout-minutes: 20\n`)).toEqual([]);
  });

  // A shell comment naming a command runs nothing, while the same words as a command do.
  it("does not count a command that only a shell comment names", () => {
    expect(boundFindings("      - run: |\n          # cargo test runs in ci.yml\n          echo ok\n")).toEqual([]);
    expect(boundFindings("      - run: |\n          echo ok\n          cargo test\n").join("\n")).toContain(
      "`cargo test`",
    );
  });

  // The bound has to be the STEP's: one nested under `with:` is an input of the action, and
  // one on the job bounds the job, which is what reports a stall as "cancelled".
  it("does not take a `timeout-minutes` under `with:` for the step's own", () => {
    const nested = boundFindings(
      "      - uses: codecov/codecov-action@v7\n        with:\n          timeout-minutes: 5\n",
    );
    expect(nested.join("\n")).toContain("carries no step `timeout-minutes`");
  });

  // Each step is its own: a bound on one does not cover the step after it.
  it("asks every step, not the first", () => {
    const steps = `      - run: pnpm install --frozen-lockfile
        timeout-minutes: 10
      - run: cargo test
`;
    const found = boundFindings(steps);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("`cargo test`");
    expect(found[0]).toContain(".github/workflows/a.yml:11 (build)");
  });

  // An action in neither list is refused by name, which is what keeps a new fetch from
  // arriving unbounded; a listed GitHub-only action passes without a bound.
  it("refuses an action it does not classify, and passes one classified as GitHub's", () => {
    expect(boundFindings("      - uses: someone/fetch-things@0123456789abcdef\n").join("\n")).toContain(
      "uses `someone/fetch-things`, which this checker does not classify",
    );
    expect(boundFindings("      - uses: ./.github/actions/new-thing\n").join("\n")).toContain(
      "uses `./.github/actions/new-thing`",
    );
    expect(boundFindings("      - uses: docker://alpine:3\n").join("\n")).toContain("uses `docker://alpine:3`");
    for (const uses of [
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      "actions/upload-artifact@v7",
      "actions/download-artifact@v8",
      "actions/upload-pages-artifact@v5",
      "actions/deploy-pages@v5",
      "actions/github-script@v9",
      "swatinem/rust-cache@v2",
      "./.github/actions/playwright-version",
    ]) {
      expect(boundFindings(`      - uses: ${uses}\n`), uses).toEqual([]);
    }
  });

  // A step this reader cannot see into is reported, not passed over.
  it("refuses a step written as a flow mapping", () => {
    expect(boundFindings("      - { run: cargo test }\n").join("\n")).toContain("flow mapping");
  });

  // The sequence style where items sit at `steps:`'s own column reads the same.
  it("reads steps written at their key's own column", () => {
    const text = workflow("").replace("    steps:\n", "    steps:\n    - run: cargo test\n");
    expect(boundsIn(text).join("\n")).toContain("`cargo test`");
    const bounded = workflow("").replace(
      "    steps:\n",
      "    steps:\n    - run: cargo test\n      timeout-minutes: 15\n",
    );
    expect(boundsIn(bounded)).toEqual([]);
  });
});

describe("the Codecov upload count", () => {
  const upload = (name) => `      - name: ${name}
        uses: codecov/codecov-action@303a32d7a59b442fa8d48b6a1cc6825c09c847a5
        timeout-minutes: 5
        with:
          name: ${name}
`;
  // ci.yml's arrangement: one job producing a report, one matrix job producing one per
  // shard, and a job that needs both and makes one upload per report.
  const HEALTHY_UPLOADS = `name: A
on:
  push:
jobs:
  unit:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo unit
  e2e:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    strategy:
      matrix:
        shard: [1, 2, 3]
    steps:
      - run: echo e2e
  coverage:
    needs: [unit, e2e]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
${upload("unit")}${upload("e2e-1")}${upload("e2e-2")}${upload("e2e-3")}`;
  const waitsFor = (n) => `codecov:\n  notify:\n    after_n_builds: ${n}\n`;
  const uploadFindings = (text, codecovSource = waitsFor(4)) =>
    inspect({
      workflowSources: [{ path: ".github/workflows/a.yml", text }],
      manifestSource: MANIFEST,
      codecovSource,
    }).findings.filter((f) => /Codecov|after_n_builds/.test(f));

  it("passes one upload per report from a job that needs every producer", () => {
    expect(uploadFindings(HEALTHY_UPLOADS)).toEqual([]);
  });

  // A matrix leg added without an upload is a report Codecov never sees.
  it("rejects a shard added without an upload", () => {
    const text = HEALTHY_UPLOADS.replace("shard: [1, 2, 3]", "shard: [1, 2, 3, 4]");
    expect(uploadFindings(text).join("\n")).toContain("produce 5 report(s) (unit 1 + e2e 4)");
  });

  // An upload dropped leaves a report behind, and leaves the count waiting for one more.
  it("rejects an upload dropped, against both the reports and the waiting count", () => {
    const found = uploadFindings(HEALTHY_UPLOADS.replace(upload("e2e-3"), ""));
    expect(found.join("\n")).toContain("makes 3 Codecov upload(s), but the jobs it needs produce 4");
    expect(found.join("\n")).toContain("`codecov.notify.after_n_builds` is 4, but");
  });

  // Codecov's default posts after the first upload, which is the partial status this exists
  // to keep out; a count written below the uploads does the same later.
  it("rejects a waiting count that is unset or below the uploads, and accepts it once equal", () => {
    expect(uploadFindings(HEALTHY_UPLOADS, null).join("\n")).toContain("is unset, which Codecov reads as 1");
    expect(uploadFindings(HEALTHY_UPLOADS, "coverage:\n  status: {}\n").join("\n")).toContain("is unset");
    expect(uploadFindings(HEALTHY_UPLOADS, waitsFor(3)).join("\n")).toContain("is 3, but");
    expect(uploadFindings(HEALTHY_UPLOADS, waitsFor(5)).join("\n")).toContain("is 5, but");
    expect(uploadFindings(HEALTHY_UPLOADS, `# the count\n${waitsFor(4)}`)).toEqual([]);
  });

  it("refuses a waiting count that is not a count", () => {
    expect(uploadFindings(HEALTHY_UPLOADS, waitsFor("four")).join("\n")).toContain("which is not a count");
    expect(uploadFindings(HEALTHY_UPLOADS, waitsFor(0)).join("\n")).toContain("which is not a count");
  });

  // The arrangement that posted partial statuses: each job uploading its own report.
  it("rejects uploads made from the jobs that produce the reports", () => {
    const text = HEALTHY_UPLOADS.replace("      - run: echo e2e\n", `      - run: echo e2e\n${upload("e2e")}`);
    expect(uploadFindings(text).join("\n")).toContain(
      "Codecov uploads are made from .github/workflows/a.yml (e2e), .github/workflows/a.yml (coverage)",
    );
  });

  it.each([
    ["block form", "    strategy:\n      matrix:\n        n: [1]\n"],
    ["inline", "    strategy: { matrix: { n: [1] } }\n"],
    ["inline, the key quoted", '    strategy: {"matrix": {"n": [1]}}\n'],
  ])("rejects an uploading job that is itself a matrix, written in %s", (_form, strategy) => {
    const text = HEALTHY_UPLOADS.replace("    needs: [unit, e2e]\n", `    needs: [unit, e2e]\n${strategy}`);
    expect(uploadFindings(text).join("\n")).toContain("uploads to Codecov from a matrix job");
  });

  // Every key multiplies, and a block list counts the same as a flow one.
  it("counts every matrix combination, in either list form", () => {
    const blockList = HEALTHY_UPLOADS.replace(
      "shard: [1, 2, 3]",
      "shard:\n          - 1\n          - 2\n          - 3",
    );
    expect(uploadFindings(blockList)).toEqual([]);
    const product = HEALTHY_UPLOADS.replace("shard: [1, 2, 3]", "shard: [1]\n        os: [a, b, c]");
    expect(uploadFindings(product)).toEqual([]);
    const larger = HEALTHY_UPLOADS.replace("shard: [1, 2, 3]", "shard: [1, 2]\n        os: [a, b]");
    expect(uploadFindings(larger).join("\n")).toContain("produce 5 report(s) (unit 1 + e2e 4)");
  });

  // A count this reader cannot take is refused by name rather than guessed.
  it.each([
    ["an `include`", "shard: [1, 2, 3]\n        include:\n          - shard: 4"],
    ["an expression", "shard: ${{ fromJSON(needs.plan.outputs.shards) }}"],
    ["a nested list", "shard: [[1, 2], [3]]"],
  ])("refuses a producer matrix with %s", (_, matrix) => {
    const text = HEALTHY_UPLOADS.replace("shard: [1, 2, 3]", matrix);
    expect(uploadFindings(text).join("\n")).toContain("whose matrix this checker cannot count");
  });

  it("refuses a need the workflow does not define", () => {
    const text = HEALTHY_UPLOADS.replace("needs: [unit, e2e]", "needs: [unit, e2e, lint]");
    expect(uploadFindings(text).join("\n")).toContain("needs `lint`, which .github/workflows/a.yml does not define");
  });

  // Uploads from another workflow land on the same commit, so they are counted together.
  it("counts uploads across workflows", () => {
    const other = `name: B
on:
  push:
jobs:
  extra:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
${upload("extra")}`;
    const found = inspect({
      workflowSources: [
        { path: ".github/workflows/a.yml", text: HEALTHY_UPLOADS },
        { path: ".github/workflows/b.yml", text: other },
      ],
      manifestSource: MANIFEST,
      codecovSource: waitsFor(4),
    }).findings;
    expect(found.join("\n")).toContain(".github/workflows/a.yml (coverage), .github/workflows/b.yml (extra)");
  });

  it("refuses a waiting count with nothing uploading, and says nothing when neither is there", () => {
    const none = HEALTHY_UPLOADS.replace(/      - name: [\s\S]*$/, "      - run: echo none\n");
    expect(uploadFindings(none).join("\n")).toContain("no workflow uploads to Codecov");
    expect(uploadFindings(none, null)).toEqual([]);
  });
});

describe("a required context Codecov reports", () => {
  const upload = (name) => `      - name: ${name}
        uses: codecov/codecov-action@303a32d7a59b442fa8d48b6a1cc6825c09c847a5
        timeout-minutes: 5
        with:
          name: ${name}
`;
  // ci.yml's arrangement: the uploads wait for the producers, the producers wait for a
  // preflight, and nothing on that chain carries a condition.
  const UPLOADED_ON_EVERY_PR = `name: A
on:
  pull_request:
jobs:
  preflight:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo scope
  unit:
    needs: preflight
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo unit
  coverage:
    needs: [unit]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
${upload("unit")}`;
  const requiring = (extra = {}) =>
    JSON.stringify({
      integration_id: 15368,
      contexts: ["gate"],
      codecov_integration_id: 254,
      codecov_contexts: ["codecov/project"],
      ...extra,
    });
  const requiredFindings = (text, manifest = requiring(), codecovSource = null) =>
    inspect({
      workflowSources: [{ path: ".github/workflows/a.yml", text }],
      manifestSource: manifest,
      codecovSource,
    }).findings.filter((f) => /codecov/.test(f));

  it("passes uploads that run on every pull request", () => {
    expect(requiredFindings(UPLOADED_ON_EVERY_PR)).toEqual([]);
  });

  // The documentation-only skip ci.yml carried: a condition anywhere on the chain the
  // uploads wait for leaves the pull requests it skips with nothing for Codecov to report.
  it.each(["preflight", "unit", "coverage"])("rejects a condition on `%s`, which the uploads wait for", (job) => {
    const text = UPLOADED_ON_EVERY_PR.replace(
      `  ${job}:\n`,
      `  ${job}:\n    if: needs.preflight.outputs.code == 'true'\n`,
    );
    expect(requiredFindings(text).join("\n")).toContain(
      `.github/workflows/a.yml (${job}): carries \`if: needs.preflight.outputs.code == 'true'\``,
    );
  });

  it("accepts `always()`, which skips no pull request", () => {
    const text = UPLOADED_ON_EVERY_PR.replace("  coverage:\n", "  coverage:\n    if: always()\n");
    expect(requiredFindings(text)).toEqual([]);
  });

  // The same skip written on the upload step rather than on a job: the pull requests it
  // skips are one upload short of the count Codecov waits for.
  it("rejects a condition on an upload step, and accepts `always()` there", () => {
    const step = (cond) =>
      UPLOADED_ON_EVERY_PR.replace("      - name: unit\n", `      - name: unit\n        if: ${cond}\n`);
    expect(requiredFindings(step("github.event_name == 'push'")).join("\n")).toContain(
      "a Codecov upload carries `if: github.event_name == 'push'`",
    );
    expect(requiredFindings(step("${{ github.event_name == 'push' }}")).join("\n")).toContain(
      "a Codecov upload carries `if: github.event_name == 'push'`",
    );
    expect(requiredFindings(step("always()"))).toEqual([]);
  });

  // Codecov posts `codecov/project` from the `default` status under `coverage.status.project`,
  // and with no `coverage.status` at all from its own defaults.
  describe("against the status configuration", () => {
    const status = (project) => `coverage:\n  status:\n${project}    patch:\n      default: {}\n`;
    const THRESHOLD = "    project:\n      default:\n        threshold: 0.05%\n";
    const found = (codecov, manifest = requiring()) =>
      requiredFindings(UPLOADED_ON_EVERY_PR, manifest, codecov).join("\n");

    it("passes the default status configured, and no status configuration at all", () => {
      expect(found(status(THRESHOLD))).toBe("");
      expect(found(null)).toBe("");
      expect(found("ignore:\n  - src/x.ts\n")).toBe("");
    });

    // Codecov's own basic configuration turns the default status on with `project: true`.
    it("passes `project: true`, which turns on the default status alone", () => {
      expect(found(status("    project: true\n"))).toBe("");
      const named = requiring({ codecov_contexts: ["codecov/project/app"] });
      expect(found(status("    project: true\n"), named)).toContain("which turns on the default status alone");
    });

    it.each([
      ["a flow mapping", "    project: { default: { threshold: 1% } }\n", "as a flow mapping; write it in block form"],
      ["another scalar", "    project: yes\n", "to `yes`, which is neither a status definition nor `true`"],
    ])("refuses %s it cannot read as a status", (_, project, message) => {
      expect(found(status(project))).toContain(message);
    });

    it.each([
      ["`project: off`", status("    project: off\n"), "turns `coverage.status.project` off (`off`)"],
      ["`project: false`", status("    project: false\n"), "turns `coverage.status.project` off (`false`)"],
      [
        "`default: false`",
        status("    project:\n      default: false\n"),
        "turns `coverage.status.project.default` off (`false`)",
      ],
      [
        "only a named status",
        status("    project:\n      app:\n        target: 80%\n"),
        "defines no `coverage.status.project.default`",
      ],
      [
        "no project status",
        "coverage:\n  status:\n    patch:\n      default: {}\n",
        "defines no `coverage.status.project`",
      ],
    ])("rejects %s", (_, codecov, message) => {
      expect(found(codecov)).toContain(message);
    });

    it("leaves a status nothing requires alone", () => {
      expect(found(`coverage:\n  status:\n${THRESHOLD}    patch: off\n`)).toBe("");
    });

    it("reads a named context as the status of that name", () => {
      const named = requiring({ codecov_contexts: ["codecov/project/app"] });
      expect(found(status("    project:\n      app:\n        target: 80%\n"), named)).toBe("");
      expect(found(status(THRESHOLD), named)).toContain("defines no `coverage.status.project.app`");
      expect(found(null, named)).toContain("defines no `coverage.status`");
    });
  });

  it("rejects a trigger filter, and a `types:` narrowed below the defaults", () => {
    const filtered = UPLOADED_ON_EVERY_PR.replace(
      "  pull_request:\n",
      "  pull_request:\n    paths-ignore:\n      - 'docs/**'\n",
    );
    expect(requiredFindings(filtered).join("\n")).toContain("`on.pull_request.paths-ignore` skips the workflow");
    const narrowed = UPLOADED_ON_EVERY_PR.replace("  pull_request:\n", "  pull_request:\n    types: [opened]\n");
    expect(requiredFindings(narrowed).join("\n")).toContain("omits synchronize, reopened");
  });

  it("rejects uploads from a workflow that does not run on pull_request", () => {
    const text = UPLOADED_ON_EVERY_PR.replace("  pull_request:\n", "  push:\n");
    expect(requiredFindings(text).join("\n")).toContain("does not run on pull_request");
  });

  it("rejects a required Codecov context with nothing uploading", () => {
    const text = UPLOADED_ON_EVERY_PR.replace(upload("unit"), "      - run: echo none\n");
    expect(requiredFindings(text).join("\n")).toContain("no workflow uploads to Codecov, so it never reports");
  });

  // Without the list the same skip is only advisory, which is what keeps the rule from
  // firing on a repository whose Codecov statuses are not a merge condition.
  it("says nothing about a skipped upload when no Codecov context is required", () => {
    const text = UPLOADED_ON_EVERY_PR.replace("  unit:\n", "  unit:\n    if: github.event_name == 'push'\n");
    expect(requiredFindings(text, MANIFEST)).toEqual([]);
    expect(requiredFindings(text).join("\n")).toContain("(unit): carries");
  });

  it("refuses an entry Codecov does not report, and a missing app id", () => {
    expect(requiredFindings(UPLOADED_ON_EVERY_PR, requiring({ codecov_contexts: ["lint"] })).join("\n")).toContain(
      '`"lint"` in `codecov_contexts` is not a context Codecov reports',
    );
    expect(
      requiredFindings(UPLOADED_ON_EVERY_PR, requiring({ codecov_integration_id: undefined })).join("\n"),
    ).toContain("`codecov_integration_id` is missing");
  });

  it("keeps refusing a Codecov context written into `contexts`", () => {
    const manifest = JSON.stringify({ integration_id: 15368, contexts: ["gate", "codecov/project"] });
    expect(findingsOf(HEALTHY, { manifest }).join("\n")).toContain("a Codecov one goes in `codecov_contexts`");
  });

  describe("against the live ruleset", () => {
    const ruleset = (checks) => ({
      repo: "owner/repo",
      defaultBranch: "main",
      details: [
        {
          name: "main",
          conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
          rules: [{ type: "required_status_checks", parameters: { required_status_checks: checks } }],
        },
      ],
    });
    const compare = (checks) =>
      inspect({
        workflowSources: [{ path: ".github/workflows/a.yml", text: HEALTHY }],
        manifestSource: requiring(),
        ruleset: ruleset(checks),
      }).findings.join("\n");
    const gate = { context: "gate", integration_id: 15368 };

    it("passes the Codecov context pinned to Codecov's app", () => {
      expect(compare([gate, { context: "codecov/project", integration_id: 254 }])).not.toMatch(/ruleset/);
    });

    it("reports it pinned to GitHub Actions, which never reports it", () => {
      expect(compare([gate, { context: "codecov/project", integration_id: 15368 }])).toContain(
        "requires `codecov/project` from app 15368, but Codecov reports it as app 254",
      );
    });

    it("reports it pinned to no app, and missing from the ruleset", () => {
      expect(compare([gate, { context: "codecov/project" }])).toContain(
        "pin `integration_id` to 254 so only Codecov can satisfy it",
      );
      expect(compare([gate])).toContain("does not require `codecov/project`");
    });
  });
});

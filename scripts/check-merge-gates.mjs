#!/usr/bin/env node
// Verifies that every status check the branch ruleset requires can actually be reported
// on every pull request, and — over EVERY workflow, not only those a required context
// lives in — that a precondition one job declares is shared by the chain beneath it.
//
// GitHub's rule, and the whole reason this file exists: a workflow skipped by a TRIGGER
// filter (`on.pull_request.paths`) produces no check run at all, so a required check it
// carries stays "Expected" and the pull request can never merge; a JOB skipped by `if:`
// reports success and blocks nothing. Every path-dependent skip therefore has to live on
// the jobs and never on the trigger. The third case is the quiet one: a job skipped
// because something in its `needs:` failed ALSO reports success, so an aggregating gate
// has to run with `if: always()` and read what it waited for itself rather than lean on
// `needs:` to fail it. The fourth arrived with `concurrency:`: a CANCELLED run reports
// neither success nor failure, so nothing turns red and the pull request merely stops
// being mergeable — which is why a group that cancels has to be keyed per run. The fifth
// is a job cancelled before any runner took it: its result in `needs` is neither `failure`
// nor `cancelled`, so a gate that looks for those two passes it. A gate therefore passes a
// job on its result being `success` together with an output only a step on a runner
// writes (see checkGateVerdict).
//
// One rule here is about no gate at all, and reaches every workflow: a step that fetches
// from a host outside GitHub carries a `timeout-minutes` of its own, and a step `uses:`
// an action this file does not classify is refused until it is classified (see
// checkStepBounds). Another reaches every workflow too: the uploads to Codecov are made
// from one job after every report exists, one per report, and `.github/codecov.yml`'s
// `codecov.notify.after_n_builds` is their number (see checkCodecovUploads).
//
//   node scripts/check-merge-gates.mjs            check .github/workflows against the manifest
//   node scripts/check-merge-gates.mjs --ruleset  also diff the manifest against the live branch
//                                                 ruleset (needs `gh` authenticated as an admin)
//   node scripts/check-merge-gates.mjs --hook     check when a Claude Code PostToolUse payload
//                                                 names a workflow file or the manifest
//
// Exits 1 on findings; --hook exits 2 so the message is fed back to Claude.
//
// Zero dependencies, a YAML parser included: ci.yml runs this on a bare setup-node with no
// `pnpm install`. The reader below is not a YAML implementation — it reads the two levels
// these files actually use (events under `on:`, jobs under `jobs:`, and each one's own
// keys) and reports a file it cannot read that way as a finding, rather than passing it
// over with nothing to say.
//
// Known limits, deliberate:
//   - The ruleset is repository state, not a file, and GITHUB_TOKEN cannot read it
//     (`permissions:` has no administration scope), so CI checks the manifest against the
//     workflows and `--ruleset` closes the other half from an admin's own machine.
//   - A context reported by something other than GitHub Actions has no job to check, so
//     `contexts` refuses it by name instead of passing it over. The one exception is
//     Codecov's, listed in `codecov_contexts`: what is checked for it is that the uploads
//     it is computed from happen on every pull request (see checkCodecovRequired).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Resolved from this file rather than from the working directory: the same script runs
// from a pnpm script, from a CI step and from a PostToolUse hook, and only the first two
// are guaranteed to start at the repository root. Paths are still REPORTED relative,
// which is what a reader can act on.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOWS = ".github/workflows";
const MANIFEST = ".github/required-checks.json";

const findings = [];
const finding = (where, message) => findings.push(`${where}: ${message}`);

// Read out of the manifest, and only `--ruleset` reads it back: the workflow side has no
// say in which app reports a job.
let integrationId = null;
// The required contexts Codecov reports rather than a workflow job, and Codecov's app id.
let codecovContexts = new Set();
let codecovIntegrationId = null;

// --- the reader ---------------------------------------------------------------

// A "#" only starts a comment outside quotes and after whitespace, so a value like
// '!**/*.md' or a shell line inside a `run: |` block survives intact.
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const KEY = /^("[^"]+"|'[^']+'|[A-Za-z_][\w.-]*):(?:\s+(.*))?$/;
const unquote = (text) => text.trim().replace(/^(['"])(.*)\1$/, "$2");

// Indentation-only, and shallow by design: block scalars (`run: |`) and step lists land
// under keys nothing here reads, so their contents cannot be mistaken for a job.
//
// A sequence item gets a node of its own even though nothing reads it, and YAML's rule
// that an item may sit at its key's OWN column is why. Popping on `indent <= top.indent`
// the way a mapping key is popped would close `steps:` on its first item, and every step
// key after it would land on the JOB — where `name:` renames the check run and a step's
// `if:` overwrites the job's, since the later `set` wins. The reader then does not fail
// to read the file, which would be honest; it reports a confident diagnosis of a job that
// does not exist.
function parse(text) {
  const lines = text.split("\n");
  const root = { key: "", indent: -1, value: "", children: new Map(), items: [], from: 0, to: lines.length };
  const stack = [root];
  const close = (node, at) => {
    node.to = at;
  };
  for (let n = 0; n < lines.length; n++) {
    const line = stripComment(lines[n]);
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    const isItem = body === "-" || body.startsWith("- ");
    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      // An item closes a sibling item at its own column, but not the key it belongs to.
      const closes = isItem && !top.item ? indent < top.indent : indent <= top.indent;
      if (!closes) break;
      close(stack.pop(), n);
    }
    const parent = stack[stack.length - 1];
    if (isItem) {
      parent.items.push(body.slice(1).trim());
      stack.push({
        key: "-",
        item: true,
        indent,
        value: "",
        children: new Map(),
        items: [],
        from: n,
        to: lines.length,
      });
      continue;
    }
    const match = KEY.exec(body);
    if (!match) continue;
    // `from`/`to` bracket the node's own lines. Nothing structural is read out of them —
    // they exist so a rule that is about a job's STEPS can look at the text, which this
    // reader deliberately does not model.
    const node = {
      key: unquote(match[1]),
      indent,
      value: (match[2] ?? "").trim(),
      children: new Map(),
      items: [],
      from: n,
      to: lines.length,
    };
    parent.children.set(node.key, node);
    stack.push(node);
  }
  root.lines = lines;
  return root;
}

const textOf = (root, node) => root.lines.slice(node.from, node.to).join("\n");

// A node's text with comments taken out and whitespace run together: one line whatever form
// the value took — on the key's own line, folded onto the next, or as a block list.
const plainText = (root, node) =>
  root.lines.slice(node.from, node.to).map(stripComment).join(" ").replace(/\s+/g, " ").trim();

// Whether a job declares a matrix: `matrix:` under `strategy:`, or written inline
// (`strategy: { matrix: … }`, the key quoted or not), which the reader stores as a value with
// no children.
const hasMatrix = (root, job) => {
  const strategy = job.children.get("strategy");
  if (!strategy) return false;
  return strategy.children.has("matrix") || /(?:^|[\s{,])(["']?)matrix\1\s*:/.test(plainText(root, strategy));
};

// The bodies of the `${{ … }}` expressions in `text`, with their string literals taken out. A
// literal is single-quoted (`''` escapes a quote) and may hold `}` — `format('{0}-{1}', …)` —
// which a pattern scanning to the first `}` would take for the expression's end.
function expressionsOf(text) {
  const bodies = [];
  for (let at = text.indexOf("${{"); at !== -1; at = text.indexOf("${{", at)) {
    let body = "";
    let i = at + 3;
    for (; i < text.length && !text.startsWith("}}", i); i++) {
      if (text[i] !== "'") {
        body += text[i];
        continue;
      }
      for (i++; i < text.length; i++) {
        if (text[i] !== "'") continue;
        if (text[i + 1] === "'") i++;
        else break;
      }
      body += "''";
    }
    bodies.push(body);
    at = i + 2;
  }
  return bodies;
}

// A `runs-on` that picks its runner from the matrix: an expression reading `matrix.x` or
// `matrix['x']`, alone or inside a function such as `format`.
const matrixRunner = (runsOn) => expressionsOf(runsOn).some((body) => /\bmatrix\s*[.[]/.test(body));

// Accepts the three shapes these files use: `needs: a`, `needs: [a, b]` and a block list.
function listOf(node) {
  if (!node) return [];
  if (node.value.startsWith("[")) {
    return node.value
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(unquote)
      .filter(Boolean);
  }
  if (node.value) return [unquote(node.value)];
  return node.items.map(unquote);
}

// `if: always()` and `if: ${{ always() }}` are the same job.
const condition = (job) => {
  const node = job.children.get("if");
  if (!node) return null;
  return node.value.replace(/^\$\{\{|\}\}$/g, "").trim();
};

// The check-run name is the job's `name:` when it has one, and the job id otherwise —
// which is what the ruleset matches on.
const contextOf = (id, job) => unquote(job.children.get("name")?.value ?? "") || id;

// The whole `if:`, including the continuation lines of a block scalar. `condition()` above
// reads the node's VALUE, which for `if: >-` is the indicator and nothing else — every
// term would be invisible to a rule that asked it. This one takes the node's own lines,
// drops the key and the indicator, and joins.
function conditionText(root, job) {
  const node = job.children.get("if");
  if (!node) return null;
  const lines = textOf(root, node).split("\n");
  const first = lines[0].replace(/^\s*if:\s*/, "").replace(/^[>|][-+]?\d*\s*$/, "");
  return [first, ...lines.slice(1)]
    .join(" ")
    .replace(/\$\{\{|\}\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Splits on a top-level operator: one inside parentheses or inside quotes is not one.
function topLevelSplit(expr, op) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

// Drops parentheses that wrap the WHOLE term, however many layers. `(a) && (b)` keeps
// both; `((a))` becomes `a`. A redundant group is a group like any other in GitHub's
// expression language, so a reader that did not peel would take `(needs.x.result ==
// 'success')` for something other than the requirement it is.
function peel(term) {
  let out = term.trim();
  for (;;) {
    if (!out.startsWith("(") || !out.endsWith(")")) return out;
    let depth = 0;
    let quote = null;
    let wrapsWhole = true;
    for (let i = 0; i < out.length; i++) {
      const ch = out[i];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < out.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole) return out;
    out = out.slice(1, -1).trim();
  }
}

// `needs.<id>.result == 'success'` in either accessor form. The bracket form exists
// because a job id may carry a hyphen, which a dotted path in an expression reads as a
// subtraction.
const NEEDS_SUCCESS = /^needs(?:\.([A-Za-z_][\w-]*)|\[\s*(['"])([^'"]+)\2\s*\])\.result\s*==\s*'success'$/;

// The complement of a requirement is not one: `X.result != 'success'` holds precisely when
// X did NOT succeed, so a condition carrying it requires nothing of X. Named here rather
// than left to the unreadable-term guard below, which reports any term mentioning a needs
// result and 'success' — the right answer for a form whose meaning is unknown, the wrong
// one for a form whose meaning is known to be "nothing". `release-gate` in release.yml is
// written this way so a CANCELLED dependency reaches it, which `== 'failure'` does not
// match.
const NEEDS_NOT_SUCCESS = /^needs(?:\.([A-Za-z_][\w-]*)|\[\s*(['"])([^'"]+)\2\s*\])\.result\s*!=\s*'success'$/;

// A branch that can never be the one that holds contributes nothing to what a disjunction
// requires. `false` is the only such branch this reader recognises, and recognising it is
// what keeps `X || false` — which is `X` — from reading as "requires nothing".
const isFalseLiteral = (term) => term === "false";

// A conjunction requires the UNION of its terms. A disjunction requires the INTERSECTION
// of what its branches require: whichever branch holds, a job in every branch's set had to
// have succeeded. `X || always()` requires nothing because one branch requires nothing;
// `(a && X) || (b && X)` requires X because both do.
function evaluate(expr, unreadable) {
  const branches = topLevelSplit(expr, "||");
  if (branches.length > 1) {
    const sets = [];
    for (const branch of branches) {
      const term = peel(branch);
      if (isFalseLiteral(term)) continue;
      sets.push(evaluate(term, unreadable));
    }
    if (sets.length === 0) return new Set();
    return sets.reduce((acc, set) => new Set([...acc].filter((job) => set.has(job))));
  }
  const required = new Set();
  for (const raw of topLevelSplit(expr, "&&")) {
    const term = peel(raw);
    const match = NEEDS_SUCCESS.exec(term);
    if (match) {
      required.add(match[1] ?? match[3]);
      continue;
    }
    // A parenthesised disjunction is not opaque: it requires whatever all of its branches
    // do, which for `(X == 'success' || X == 'skipped')` is nothing and for a group that
    // repeats a term in every branch is that term.
    if (topLevelSplit(term, "||").length > 1) {
      for (const job of evaluate(term, unreadable)) required.add(job);
      continue;
    }
    if (NEEDS_NOT_SUCCESS.test(term)) continue;
    if (/needs[.[]/.test(term) && /'success'/.test(term)) unreadable.push(term);
  }
  return required;
}

// What a condition requires OUTRIGHT, and the terms it could not read. Naming the second
// set is the point: the alternative is a rule that quietly requires less than the author
// wrote, which is the direction that ships the defect this traversal exists for.
function requiredSuccesses(expr) {
  const unreadable = [];
  const required = evaluate(expr, unreadable);
  return { required, unreadable };
}

// Does a concurrency group key give every run of its own a group of its own?
//
// An ALLOWLIST of two shapes rather than a search for `github.run_id`, because a substring
// is not a guarantee: `${{ github.ref }}-${{ github.run_id == 0 }}` mentions the run id and
// evaluates to the same string for every run, and so does `${{ 0 && github.run_id }}`. Both
// passed a substring test. Deciding the general case means evaluating GitHub's expression
// language, so this refuses everything it cannot read instead — which is the same trade the
// reader above makes, and it fails toward "say something" rather than toward silence.
//
//   ${{ github.run_id }}                              a run id on its own
//   ${{ github.event.pull_request.number || … }}      the house idiom
//   ${{ github.head_ref || … }}                       GitHub's own documented example
//
// The left-hand side is an allowlist too, and that is the half it is easy to get wrong:
// `||` falls through on a FALSY left side, so the fallback only reaches `github.run_id`
// when the left side is empty off a pull request. `github.ref` is set on every event, so
// `${{ github.ref || github.run_id }}` mentions the run id and never uses it — every push
// to a branch lands in one group. Both names below are empty outside a pull request;
// anything else has to be shown to be, which is a judgement, so it is refused with the
// accepted forms named.
const PER_RUN_LEFT = ["github.event.pull_request.number", "github.head_ref"];
const PER_RUN = new RegExp(
  String.raw`\$\{\{\s*(?:(?:` +
    PER_RUN_LEFT.map((name) => name.replace(/\./g, String.raw`\.`)).join("|") +
    String.raw`)\s*\|\|\s*)?github\.run_id\s*\}\}`,
);
const perRunKey = (group) => PER_RUN.test(group);
const RUN_ID_ONLY = /\$\{\{\s*github\.run_id\s*\}\}/;

// The pull-request half of the house idiom keys a group by PULL REQUEST, which keeps one
// run per commit only while every subscribed type is one a push raises. A type beyond the
// defaults fires with no commit behind it, and alongside one: a Dependabot rebase is a
// force-push and a body edit at the same moment, so `synchronize` and `edited` start two
// runs on one head in one group, and whichever is dropped can be the check run the ruleset
// reads last. Such a workflow needs a key with the run id on its own.
const SAME_COMMIT_TYPES_OK = ["opened", "synchronize", "reopened"];
const extraTypesOf = (workflow) =>
  listOf(workflow.pullRequest?.children?.get("types")).filter((type) => !SAME_COMMIT_TYPES_OK.includes(type));

// `concurrency.queue` takes `single` (the default) or `max`, and `max` cannot be combined
// with cancelling — GitHub rejects the workflow. Checked on its own, before anything about
// the key, because a workflow that will not run reports no context at all.
const QUEUE_VALUES = new Set(["single", "max"]);

// --- the workflows ------------------------------------------------------------

function readWorkflowSources() {
  const dir = join(ROOT, WORKFLOWS);
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
        .sort()
    : [];
  return files.map((name) => ({ path: `${WORKFLOWS}/${name}`, text: readFileSync(join(dir, name), "utf8") }));
}

function readWorkflows(sources) {
  if (!sources.length) finding(WORKFLOWS, "no workflow files found — this check would pass on an empty tree");
  return sources.map(({ path, text }) => {
    const root = parse(text);
    const on = root.children.get("on");
    const jobsNode = root.children.get("jobs");
    if (!on || !jobsNode || jobsNode.children.size === 0) {
      finding(path, "could not be read as `on:` + `jobs:` — the checker below cannot speak for this file");
      return { path, text, pullRequest: null, jobs: new Map() };
    }
    // `on: [push, pull_request]` carries no place to hang a filter, so it is legal — but
    // this reader would take it for "no pull-request trigger" and pass the file over in
    // silence, which is the one outcome a checker must not produce.
    if (on.value.includes("pull_request")) {
      finding(
        path,
        "`on:` is a flow list; write the block form (`on:` then `  pull_request:`) so this checker can read it",
      );
    }
    const pullRequest = on.children.get("pull_request") ?? null;
    // The same reasoning one level down, which is where it actually bites:
    // `pull_request: { paths: [...] }` is a filter, and the reader stores the whole
    // mapping as a VALUE, leaving `children` empty — so every rule below asks an empty map
    // whether a filter is present and is told no. A block-form filter is caught; the same
    // filter in flow form was waved through with "all reportable on every pull request",
    // which is the sentence this file exists to be able to print truthfully.
    if (pullRequest && pullRequest.value) {
      finding(
        path,
        "`pull_request:` carries an inline value; write its filters in block form (`  pull_request:` then `    paths:`) " +
          "so this checker can see them — a filter it cannot see is one it will report as absent",
      );
    }
    return { path, text, root, pullRequest, jobs: jobsNode.children };
  });
}

function checkWorkflows(workflows, required) {
  const seen = new Map();
  for (const workflow of workflows) {
    if (!workflow.pullRequest) continue;
    for (const [id, job] of workflow.jobs) {
      const context = contextOf(id, job);
      if (!required.has(context)) continue;
      if (seen.has(context)) {
        finding(
          workflow.path,
          `context \`${context}\` is also reported by ${seen.get(context)} — one of them wins, unpredictably`,
        );
        continue;
      }
      seen.set(context, workflow.path);
      checkJob(workflow, id, job, context);
    }
  }
  for (const context of required) {
    if (seen.has(context)) continue;
    finding(
      MANIFEST,
      `\`${context}\` is required but no pull-request workflow reports it — the merge waits for a check that never arrives`,
    );
  }
  return seen;
}

// The ways a `pull_request:` trigger leaves some pull requests with no run at all: a
// filter key, and a `types:` that lists fewer than the three default events.
function triggerGaps(workflow) {
  const filters = ["paths", "paths-ignore", "branches", "branches-ignore"].filter((key) =>
    workflow.pullRequest.children.has(key),
  );
  const types = listOf(workflow.pullRequest.children.get("types"));
  const missingTypes = types.length
    ? ["opened", "synchronize", "reopened"].filter((event) => !types.includes(event))
    : [];
  return { filters, missingTypes };
}

function checkJob(workflow, id, job, context) {
  const where = `${workflow.path} (${id})`;
  const gaps = triggerGaps(workflow);
  // 1. The trigger has to be unfiltered, or the whole workflow — and this context with
  //    it — silently does not exist for the changes the filter excludes.
  for (const key of gaps.filters) {
    finding(
      where,
      `\`on.pull_request.${key}\` skips the whole workflow, so required context \`${context}\` reports nothing at all ` +
        `on an excluded pull request. Move the condition onto the jobs, where a skip reports success`,
    );
  }
  // 1b. `types:` is a filter too, and the quietest one: the default set is opened +
  //     synchronize + reopened, and narrowing it (`types: [opened]`) leaves every later
  //     push to the branch with no run — so the context exists on the first commit and
  //     never on the head that gets merged. Narrowing is legal only by ADDING events.
  if (gaps.missingTypes.length) {
    finding(
      where,
      `\`on.pull_request.types\` omits ${gaps.missingTypes.join(", ")}, so no run happens for that event and required context ` +
        `\`${context}\` goes missing on the head commit it produces. List the three defaults and add to them`,
    );
  }
  // 2. A matrix job reports one check per combination ("race (1)"), never the bare name.
  if (hasMatrix(workflow.root, job)) {
    finding(
      where,
      `required context \`${context}\` is a matrix job, which reports "${context} (…)" per combination and never \`${context}\``,
    );
  }
  // 3. Its own condition would skip it into a green that measured nothing.
  const cond = condition(job);
  if (cond !== null && cond !== "always()") {
    finding(
      where,
      `required context \`${context}\` carries \`if: ${cond}\`; a skipped job reports success, so the condition belongs on the jobs it gates`,
    );
  }
  // 4. `needs:` without `always()` is the quiet hole: the job is skipped when a
  //    dependency fails, and a skipped required check counts as passed.
  const needs = listOf(job.children.get("needs"));
  if (needs.length && cond !== "always()") {
    finding(
      where,
      `required context \`${context}\` has \`needs:\` but not \`if: always()\` — a failed dependency skips it, and a skip reports success`,
    );
  }
  // 5. A required context speaks for its whole workflow: a job it does not wait for is a
  //    job whose failure blocks nothing, which is how a new job joins a workflow and is
  //    never required by anyone.
  const uncovered = [...workflow.jobs.keys()].filter((other) => other !== id && !needs.includes(other));
  if (uncovered.length) {
    finding(
      where,
      `\`${context}\` does not wait for ${uncovered.join(", ")}, so a failure there blocks nothing — add them to \`needs:\` (with \`if: always()\`)`,
    );
  }
  // 6. A cancelled run is the FOURTH way a required context fails to arrive, and the one
  //    the header above had no reason to name until concurrency reached these workflows.
  //    GitHub accepts `success`, `skipped` and `neutral` as a satisfied required check;
  //    `cancelled` is neither that nor a failure, so nothing goes red — the pull request
  //    simply stops being mergeable. A group that cancels therefore has to be one that no
  //    OTHER run reporting the same context on the same commit can join, and the key that
  //    guarantees it is a per-run one. Keyed by the ref instead, a `workflow_dispatch` on
  //    a pull request's branch joins that pull request's own run (AGENTS.md tells the
  //    operator to make exactly that dispatch), and a push to the default branch joins the
  //    next push — which is how a cancelled CI run on main would leave tag-release.yml's
  //    `conclusion == 'success'` false and a version bump untagged.
  //
  //    Coarse in the same way rule 7 below is: it asks whether `github.run_id` appears in
  //    the key, not what the whole expression evaluates to.
  //    Both levels, because a group on the JOB cancels the same check run a group on the
  //    workflow would.
  for (const [level, node] of [
    ["workflow", workflow.root.children.get("concurrency")],
    ["job", job.children.get("concurrency")],
  ]) {
    if (!node) continue;
    // The flow form (`concurrency: { group: …, cancel-in-progress: true }`) is stored as
    // a VALUE with no children, so every read below would find nothing and this rule
    // would report the safest possible answer about a group it never saw. Refused for
    // the same reason `pull_request:` in flow form is refused above.
    if (node.value) {
      finding(
        where,
        `${level} \`concurrency:\` for \`${context}\` carries an inline value; write it in block form (\`group:\` and ` +
          `\`cancel-in-progress:\` on their own lines) so this checker can see the key — one it cannot see is one it ` +
          `will report as absent`,
      );
      continue;
    }
    const group = node.children.get("group")?.value ?? "";
    const cancel = unquote(node.children.get("cancel-in-progress")?.value ?? "");
    const queue = unquote(node.children.get("queue")?.value ?? "");
    // NOT `=== "true"`. GitHub takes an expression here, and reading `${{ … }}` as "does
    // not cancel" would pass exactly the arrangement this rule exists to refuse. Absent
    // is the documented default of false; anything else counts as cancelling.
    const cancels = cancel !== "" && cancel !== "false";
    // The block has to be legal before it can be safe. Both of these are checked whatever
    // the key is: an unknown value and the forbidden pairing are workflow errors, and a
    // workflow GitHub refuses to run reports no check run at all — the "Expected" forever
    // outcome this whole file exists to keep out, arriving by a different door.
    if (queue && !QUEUE_VALUES.has(queue)) {
      finding(
        where,
        `${level} \`concurrency.queue\` for \`${context}\` is \`${queue}\`; the documented values are ` +
          `${[...QUEUE_VALUES].map((v) => `\`${v}\``).join(" and ")}`,
      );
    }
    if (queue === "max" && cancels) {
      finding(
        where,
        `${level} \`concurrency\` for \`${context}\` combines \`queue: max\` with \`cancel-in-progress: ${cancel}\`, ` +
          `which GitHub rejects — they describe opposite treatments of a run already in the group`,
      );
    }
    // `cancel-in-progress: false` is NOT on its own a group nothing is lost from.
    // `concurrency.queue` defaults to `single`, which keeps one pending run and cancels it
    // when the next arrives, so a shared group drops runs either way; `queue: max` is what
    // raises that to 100.
    const keepsPending = queue === "max";
    const extraTypes = extraTypesOf(workflow);
    if ((cancels || !keepsPending) && perRunKey(group) && extraTypes.length && !RUN_ID_ONLY.test(group)) {
      finding(
        where,
        `\`${context}\` comes from a ${level} whose concurrency group \`${group}\` is keyed per pull request, while ` +
          `\`on.pull_request.types\` adds ${extraTypes.join(", ")} — a type that fires on a head another run is already ` +
          `reporting on, so the two share the group and the dropped one can leave the context at \`cancelled\`. Key ` +
          `the group on \`github.run_id\` alone`,
      );
    }
    if ((cancels || !keepsPending) && !perRunKey(group)) {
      finding(
        where,
        `\`${context}\` comes from a ${level} whose concurrency group \`${group}\` can drop a run and is not keyed ` +
          `per run — two runs reporting it on one commit share the group, and the dropped one leaves the context at ` +
          `\`cancelled\`, which satisfies no merge. Key the non-pull-request case on \`github.run_id\`` +
          (cancels ? "" : ", or add `queue: max` so a pending run is not replaced"),
      );
    }
  }
  // 7. A gate that waits for everything and then fails on nothing is the worst outcome
  //    here: a required check that is green by construction. The rules above are all
  //    about the job's own keys and cannot see that, because the failing part lives in a
  //    step.
  if (cond === "always()") checkGateVerdict(workflow, id, job, context, needs);
}

// `NAME: a b c` in a step's own `env:`, as the list it is; null when the step carries no
// such variable. A variable written on another step never reaches this one's script.
function envList(step, name) {
  const value = step.env.get(name);
  return value === undefined ? null : unquote(value).split(/\s+/).filter(Boolean);
}

const NEEDS_JSON = /^\$\{\{\s*toJSON\(\s*needs\s*\)\s*\}\}$/;
const NEEDS_OUTPUTS =
  /^\$\{\{\s*toJSON\(\s*needs(?:\.([A-Za-z_][\w-]*)|\[\s*['"]([^'"]+)['"]\s*\])\.outputs\s*\)\s*\}\}$/;

// A `SKIPS` entry: the job, and the answer its condition reads.
const SKIP_ENTRY = /^([A-Za-z_][\w-]*)=([A-Za-z_][\w-]*)$/;

// The condition a job left out on an answer carries: that answer, read whole, against the one
// word that runs it. `== 'true'` and `!= 'false'` both skip the job on `false`, which is the
// only answer the gate accepts a skip on; any other answer leaves the job skipped and the gate
// red, which is the side a slip should fall on.
const LEFT_OUT_ON =
  /^needs(?:\.([A-Za-z_][\w-]*)|\[\s*['"]([^'"]+)['"]\s*\])\.outputs\.([A-Za-z_][\w-]*)\s*(?:==\s*'true'|!=\s*'false')$/;

const RAN_OUTPUT = /^\$\{\{\s*steps\.([A-Za-z_][\w-]*)\.outputs\.ran\s*\}\}$/;

// What keeps a job from proving to its gate that a runner took it, or null. The proof is a
// job output named `ran`, read from a step that writes `ran=true` on every run of the job.
function ranGap(root, job) {
  if (job.children.has("uses")) return "calls a reusable workflow, so no step of its own writes an output";
  const value = unquote(job.children.get("outputs")?.children.get("ran")?.value ?? "");
  const match = RAN_OUTPUT.exec(value);
  if (!match) return "declares no `ran` output read from a step (`ran: ${{ steps.<id>.outputs.ran }}`)";
  const step = stepsOf(root, job).find((candidate) => unquote(candidate.keys.get("id") ?? "") === match[1]);
  if (!step) return `reads \`ran\` from a step \`${match[1]}\` it does not have`;
  if (step.keys.has("if")) {
    return `writes \`ran\` in a step that carries \`if:\`, so the job can pass without writing it`;
  }
  const script = step.run.join("\n");
  if (!/\bran=true\b/.test(script) || !/GITHUB_OUTPUT/.test(script)) {
    return `has a step \`${match[1]}\` that does not write \`ran=true\` to \`$GITHUB_OUTPUT\``;
  }
  return null;
}

// `listed` names every member of `expected` once, in any order, and nothing else.
const sameSet = (listed, expected) => {
  const names = new Set(listed);
  const wanted = new Set(expected);
  return names.size === listed.length && names.size === wanted.size && listed.every((item) => wanted.has(item));
};

// The verdict of a required context's gate. A job cancelled before any runner took it
// reaches `needs` with a result that is neither `failure` nor `cancelled`, so the result is
// not what says a job ran. The gate asks each job for two things, a result of `success` and
// the `ran` output, and accepts a skip only for the jobs the workflow leaves out by design.
// Six parts hold that. The step's variables are read from that step's own `env:`, since a
// variable written on another step never reaches its script:
//
//   - one step runs `exit 1`, is handed `NEEDS: ${{ toJSON(needs) }}` and carries no `if:` —
//     a verdict behind a condition is skipped whenever the condition misses a case;
//   - that step's `JOBS` names every job in the gate's `needs:` once, since the script walks
//     `JOBS`;
//   - its `SKIPS` names once every needed job that carries an `if:` of its own, no more and
//     no fewer, each as `job=answer`: a conditional job outside the list fails every run that
//     leaves it out, and an unconditional job inside it may be skipped;
//   - where a job may be skipped, its `SWITCHES` is every output of one job the gate waits
//     for: the script reads each job's answer out of it and accepts a skip on `false` alone,
//     so a step without the variable fails every run that leaves those jobs out;
//   - each listed job's condition reads its own answer, of that job, and nothing else
//     (LEFT_OUT_ON), and that job declares the answer as an output: a job left out on one
//     answer while the gate reads another fails the gate on a skip by design, and an answer
//     no job declares is empty on every run;
//   - every needed job writes `ran` (see ranGap).
//
// Coarse where it reads the script: what the script does with those values is held by
// scripts/gate-verdict.test.mjs, which runs it.
function checkGateVerdict(workflow, id, job, context, needs) {
  const where = `${workflow.path} (${id})`;
  const root = workflow.root;
  const verdict = stepsOf(root, job).find((step) => /\bexit 1\b/.test(step.run.join("\n")));
  if (!verdict || !NEEDS_JSON.test(unquote(verdict.env.get("NEEDS") ?? ""))) {
    finding(
      where,
      `gate \`${context}\` has no step that runs \`exit 1\` and is handed \`NEEDS: \${{ toJSON(needs) }}\` in its own ` +
        `\`env:\` — with \`if: always()\` it reports success whatever its dependencies did, which makes it a required ` +
        `check that cannot fail`,
    );
    return;
  }
  if (verdict.keys.has("if")) {
    finding(
      where,
      `the step of gate \`${context}\` that runs \`exit 1\` carries \`if: ${verdict.keys.get("if")}\`; a case the ` +
        `condition does not name skips the verdict and the gate passes. Run the step on every run and decide in its script`,
    );
  }
  const jobs = envList(verdict, "JOBS");
  if (!jobs || !sameSet(jobs, needs)) {
    finding(
      where,
      `the verdict step of gate \`${context}\` judges \`JOBS: ${(jobs ?? []).join(" ")}\` and the gate waits for ` +
        `\`needs: ${needs.join(" ")}\`; the step's list has to name each of those jobs once, or a job the gate waits ` +
        `for is one it never judges`,
    );
  }
  const skips = envList(verdict, "SKIPS") ?? [];
  const malformed = skips.filter((entry) => !SKIP_ENTRY.test(entry));
  if (malformed.length > 0) {
    finding(
      where,
      `the verdict step of gate \`${context}\` lists \`${malformed.join(" ")}\` in \`SKIPS\`; each entry has to be ` +
        `\`<job>=<answer>\`, the job and the answer its condition reads, or the script reads no answer for that job ` +
        `and fails every run that leaves it out`,
    );
  }
  const skipped = skips.map((entry) => entry.split("=")[0]);
  const conditional = needs.filter((dep) => workflow.jobs.get(dep)?.children.has("if"));
  if (!sameSet(skipped, conditional)) {
    finding(
      where,
      `the verdict step of gate \`${context}\` accepts a skip for \`SKIPS: ${skips.join(" ")}\`, and the jobs the gate ` +
        `waits for that carry an \`if:\` are \`${conditional.join(" ")}\`; the step's list has to name each of those ` +
        `once and no other, or a skip by design fails the gate, or a job with no condition may be skipped`,
    );
  }
  if (conditional.length > 0) {
    const read = NEEDS_OUTPUTS.exec(unquote(verdict.env.get("SWITCHES") ?? ""));
    const decider = read ? (read[1] ?? read[2]) : null;
    if (!decider || !needs.includes(decider)) {
      finding(
        where,
        `the verdict step of gate \`${context}\` carries \`SWITCHES: ${verdict.env.get("SWITCHES") ?? ""}\`; its ` +
          `script reads each job's answer out of it and accepts a skip on \`false\` alone, so the step has to be ` +
          `handed every output of a job the gate waits for (\`SWITCHES: \${{ toJSON(needs.<job>.outputs) }}\`), or ` +
          `every run that leaves a job out fails the gate`,
      );
    } else {
      const declared = workflow.jobs.get(decider)?.children.get("outputs")?.children;
      for (const entry of skips) {
        const parts = SKIP_ENTRY.exec(entry);
        if (!parts) continue;
        const [, dep, answer] = parts;
        const other = workflow.jobs.get(dep);
        if (!other?.children.has("if")) continue;
        const cond = LEFT_OUT_ON.exec(condition(other));
        if (!cond || (cond[1] ?? cond[2]) !== decider || cond[3] !== answer) {
          finding(
            where,
            `\`${dep}\` is left out on \`if: ${condition(other)}\`, and gate \`${context}\` accepts its skip on ` +
              `\`${decider}\`'s answer \`${answer}\`; the condition has to read that answer alone ` +
              `(\`needs.${decider}.outputs.${answer} == 'true'\`, or \`!= 'false'\`), or a skip by design fails ` +
              `the gate, or the gate accepts a skip its answer did not decide`,
          );
        }
        if (!declared?.has(answer)) {
          finding(
            where,
            `\`SKIPS\` leaves \`${dep}\` out on \`${decider}\`'s answer \`${answer}\`, and \`${decider}\` declares no ` +
              `such output; the answer reads empty on every run, so the job never runs and the gate fails every run`,
          );
        }
      }
    }
  }
  for (const dep of needs) {
    const other = workflow.jobs.get(dep);
    if (!other) continue;
    const gap = ranGap(root, other);
    if (gap) {
      finding(
        where,
        `\`${dep}\` ${gap}; gate \`${context}\` passes a job on its result together with that output, because the ` +
          `result of a job no runner took does not say that it never ran`,
      );
    }
  }
}

// --- preconditions a consumer declares ------------------------------------------

// Everything above speaks for the jobs a required context waits on, in workflows that
// trigger on `pull_request`. This speaks for every workflow, because what it catches is
// not about a merge gate: it is a job declaring a precondition that the jobs beneath it do
// not share.
//
// If job B will not run unless X succeeded, then a job B also needs — one that runs BEFORE
// B without waiting for X — can still run on a run where X failed, and produce something B
// will never use. `release.yml` was exactly that: `build` required `licenses`,
// `create-release` did not, so a failed notice still created the draft that `build` would
// then never fill, and publishing that draft is what ships the demo.
//
// Deliberately its own traversal rather than a relaxation of the gate above: that path is
// entered only for a required context, and its rules (4 in particular, `needs:` without
// `if: always()`) are statements about a merge gate that misfire on an ordinary job.
function checkPreconditionChains(workflows) {
  for (const workflow of workflows) {
    if (!workflow.root || workflow.jobs.size === 0) continue;
    const needsOf = new Map();
    for (const [id, job] of workflow.jobs) needsOf.set(id, listOf(job.children.get("needs")));
    // Transitive, because a chain satisfies the requirement as well as a direct edge does.
    const reaches = (from, target, seen = new Set()) => {
      for (const next of needsOf.get(from) ?? []) {
        if (next === target) return true;
        if (seen.has(next)) continue;
        seen.add(next);
        if (reaches(next, target, seen)) return true;
      }
      return false;
    };
    for (const [id, job] of workflow.jobs) {
      const cond = conditionText(workflow.root, job);
      if (!cond) continue;
      const { required, unreadable } = requiredSuccesses(cond);
      for (const term of unreadable) {
        finding(
          `${workflow.path} (${id})`,
          `\`if:\` names a \`needs\` result and 'success' in a form this checker will not read: \`${term}\`. ` +
            `Write it as \`needs.<job>.result == 'success'\` joined by \`&&\`, or the rule below requires less ` +
            `than the condition does and says nothing about the difference`,
        );
      }
      for (const target of required) {
        for (const sibling of needsOf.get(id) ?? []) {
          if (sibling === target || required.has(sibling)) continue;
          if (reaches(sibling, target)) continue;
          finding(
            `${workflow.path} (${sibling})`,
            `runs ahead of \`${id}\`, which will not run unless \`${target}\` succeeded — but \`${sibling}\` ` +
              `does not wait for \`${target}\`, so on a run where \`${target}\` fails it still runs and produces ` +
              `something nothing consumes. Add \`${target}\` to \`${sibling}\`'s \`needs:\``,
          );
        }
      }
    }
  }
}

// What a pull request's own fields change under, which is NOT one event. `edited` carries
// the body and the title; a label added or removed is `labeled` / `unlabeled` and raises no
// `edited` at all. A workflow subscribing to `edited` alone therefore re-runs for every
// change to a labelled pull request except the one it reads.
const PR_FIELD_EVENTS = {
  body: ["edited"],
  title: ["edited"],
  labels: ["labeled", "unlabeled"],
};

/** One hop of an expression's access path. GitHub's expression syntax spells a property
 *  two ways — `a.b` and `a['b']` — and they are the same access, so a rule reading only
 *  the first is one that anyone writing the second walks straight past. */
const hop = (name) => `(?:\\.\\s*${name}|\\[\\s*(?:'${name}'|"${name}")\\s*\\])`;

// A workflow that reads one of those fields has to run when that field changes, and by
// default it does not: `pull_request:` with no `types:` is opened / synchronize /
// reopened, none of which any of them is. Without the right type the verdict taken when
// the pull request opened stands over whatever the field says afterwards — a body
// corrected after a failure produces no new run, and a body edited into a violation keeps
// the green it already has.
//
// Keyed on the CONSUMPTION rather than on a workflow's name, so the next check that reads
// one of these inherits it. EVERY reference is collected rather than the first: one
// workflow can read the body in one step and the labels in another, and what those two
// need are different sets. Both spellings of every hop are read — `a.b` and `a['b']` are
// the same access in an expression and mix freely within one path — so what the rule is
// about is REACHING the field rather than one way of writing it.
//
// What it does not see is a path that gets there without naming it: `toJSON(github.event)`
// carries the body, and so does a value handed down through an output or an input. Those
// are outside a lexical reading, and a rule firing on `github.event` whole would ask every
// workflow for every event type.
function checkPullRequestFieldConsumers(workflows) {
  const names = Object.keys(PR_FIELD_EVENTS).join("|");
  // The FIELD hop keeps a capture per spelling, since exactly one of them can match.
  const fieldPattern = new RegExp(
    `github\\s*${hop("event")}\\s*${hop("pull_request")}\\s*` +
      `(?:\\.\\s*(${names})\\b|\\[\\s*(?:'(${names})'|"(${names})")\\s*\\])`,
    "g",
  );
  for (const workflow of workflows) {
    if (!workflow.pullRequest || !workflow.text) continue;
    const fields = [...new Set([...workflow.text.matchAll(fieldPattern)].map((m) => m[1] ?? m[2] ?? m[3]))].sort();
    if (!fields.length) continue;
    const types = listOf(workflow.pullRequest.children?.get("types"));
    for (const field of fields) {
      const missing = PR_FIELD_EVENTS[field].filter((type) => !types.includes(type));
      if (!missing.length) continue;
      finding(
        workflow.path,
        `reads \`github.event.pull_request.${field}\`, which changes under ` +
          `${PR_FIELD_EVENTS[field].join(" / ")} — but \`on.pull_request.types\` is missing ` +
          `${missing.join(", ")}, so the verdict from the open stands however that field is changed afterwards. ` +
          `Add it beside the defaults (\`types: [opened, synchronize, reopened, ${missing.join(", ")}]\`)`,
      );
    }
  }
}

// --- step bounds ---------------------------------------------------------------

// The steps that fetch from a host outside GitHub, by the action they use. Each carries a
// `timeout-minutes` of its own, so a stall there fails that step, named, inside its job's
// budget — rather than running the job out and reporting only "cancelled". What each
// fetches from, and the bound it carries, are in
// .github/actions/install-browsers/action.yml's header.
const FETCHING_ACTIONS = new Set([
  "pnpm/action-setup",
  "dtolnay/rust-toolchain",
  "taiki-e/cache-cargo-install-action",
  "tauri-apps/tauri-action",
  "codecov/codecov-action",
  "./.github/actions/install-browsers",
]);

// The actions whose fetches stay on GitHub (its repositories, its cache, its artifact and
// Pages services, its API), and the local ones that fetch nothing. A step using one of
// these needs no bound of its own.
const GITHUB_ONLY_ACTIONS = new Set([
  "actions/checkout",
  "actions/setup-node",
  "actions/upload-artifact",
  "actions/download-artifact",
  "actions/upload-pages-artifact",
  "actions/deploy-pages",
  "actions/github-script",
  "dependabot/fetch-metadata",
  "swatinem/rust-cache",
  "./.github/actions/playwright-version",
]);

// The commands a `run:` fetches from outside GitHub with, matched in the step's script
// with its shell comment lines left out. `cargo build` is matched with or without
// `--release`, since a debug build fetches the same crates, and `tauri build` runs one.
// `playwright install` is the browser download a job makes without the install-browsers
// action, which is what a Windows job does.
const FETCHING_COMMANDS = [
  ["pnpm install", /\bpnpm\s+install\b/],
  ["cargo about generate", /\bcargo\s+about\s+generate\b/],
  ["cargo test", /\bcargo\s+test\b/],
  ["cargo build", /\bcargo\s+build\b/],
  ["tauri build", /\btauri\s+build\b/],
  ["playwright install", /\bplaywright\s+install\b/],
];

const BLOCK_SCALAR = /^[|>][-+0-9]*$/;

/**
 * The steps of one job, each as the keys written at its own column — read here from the
 * job's `steps:` lines, since the reader above keeps no node for a sequence item. A key's
 * nested lines (`with:`, `env:`) belong to that key and are not the step's; `run:` keeps
 * its whole script, inline or as a block, and `env:` its entries, the variables that step
 * alone is handed. A step written as a flow mapping is returned with `flow` set rather
 * than read.
 */
function stepsOf(root, job) {
  const node = job.children.get("steps");
  if (!node) return [];
  const steps = [];
  let itemIndent = -1;
  let step = null;
  let column = -1;
  let key = null;
  let envIndent = -1;
  for (let n = node.from + 1; n < node.to; n++) {
    const raw = root.lines[n];
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    if (step && key === "run" && indent > column) {
      step.run.push(raw.trim());
      continue;
    }
    const line = stripComment(raw);
    if (!line.trim()) continue;
    const body = line.trim();
    if (step && key === "env" && indent > column) {
      if (envIndent === -1) envIndent = indent;
      const entry = indent === envIndent ? KEY.exec(body) : null;
      if (entry) step.env.set(unquote(entry[1]), (entry[2] ?? "").trim());
      continue;
    }
    const isItem = body === "-" || body.startsWith("- ");
    if (isItem && (itemIndent === -1 || indent === itemIndent)) {
      itemIndent = indent;
      const content = body.slice(1).trimStart();
      step = { line: n + 1, keys: new Map(), env: new Map(), run: [], flow: content.startsWith("{") };
      steps.push(step);
      column = indent + (body.length - content.length);
      key = null;
      envIndent = -1;
      if (!content || step.flow) continue;
      const match = KEY.exec(content);
      if (!match) continue;
      key = unquote(match[1]);
      const value = (match[2] ?? "").trim();
      step.keys.set(key, value);
      if (key === "run" && !BLOCK_SCALAR.test(value)) step.run.push(value);
      continue;
    }
    if (!step || indent !== column) continue;
    const match = KEY.exec(body);
    if (!match) continue;
    key = unquote(match[1]);
    envIndent = -1;
    const value = (match[2] ?? "").trim();
    step.keys.set(key, value);
    if (key === "run" && !BLOCK_SCALAR.test(value)) step.run.push(value);
  }
  return steps;
}

/** The action a step's `uses:` names, without its ref. */
const actionOf = (uses) => {
  const name = unquote(uses);
  return name.startsWith("./") || name.startsWith("docker://") ? name : name.replace(/@.*$/, "");
};

// Every step of every workflow is asked what it fetches. A listed action or command is a
// fetch from outside GitHub and has to carry its own `timeout-minutes` — on the STEP: the
// job's bound is the hang detector for the whole job, and a step that has none of its own
// is exactly the one whose stall is reported as "cancelled" with the reason in the log.
// An action in neither list is refused by name, so one that fetches from outside GitHub
// cannot arrive without someone deciding which list it belongs to.
//
// Read lexically: a `run:` that reaches a fetch through a script file or a package script
// (`pnpm some-script` running `cargo test`) is not seen.
function checkStepBounds(workflows) {
  for (const workflow of workflows) {
    if (!workflow.root) continue;
    for (const [id, job] of workflow.jobs) {
      for (const step of stepsOf(workflow.root, job)) {
        const where = `${workflow.path}:${step.line} (${id})`;
        if (step.flow) {
          finding(where, "a step written as a flow mapping; write it in block form so this checker can read it");
          continue;
        }
        const fetches = [];
        if (step.keys.has("uses")) {
          const action = actionOf(step.keys.get("uses"));
          if (FETCHING_ACTIONS.has(action)) fetches.push(action);
          else if (!GITHUB_ONLY_ACTIONS.has(action)) {
            finding(
              where,
              `uses \`${action}\`, which this checker does not classify. If it fetches from a host outside GitHub, ` +
                `add it to FETCHING_ACTIONS in scripts/check-merge-gates.mjs and give the step a \`timeout-minutes\`; ` +
                `if everything it fetches is GitHub's, add it to GITHUB_ONLY_ACTIONS`,
            );
          }
        }
        const script = step.run.filter((line) => !line.startsWith("#")).join("\n");
        for (const [name, pattern] of FETCHING_COMMANDS) if (pattern.test(script)) fetches.push(`\`${name}\``);
        if (!fetches.length || step.keys.get("timeout-minutes")) continue;
        finding(
          where,
          `fetches from outside GitHub (${fetches.join(", ")}) but carries no step \`timeout-minutes\` — a stall ` +
            `there runs the job out and reports only "cancelled". Bound the step; how each bound is sized is ` +
            `in .github/actions/install-browsers/action.yml`,
        );
      }
    }
  }
}

// Every job carries its own `timeout-minutes`: without one a hung runner holds the job for the
// six-hour default, and a gate waiting on it reports nothing until then. A job that calls a
// reusable workflow (`uses:` on the job) takes no `timeout-minutes` key at all, and its own
// jobs are asked in their own file.
function checkJobBounds(workflows) {
  for (const workflow of workflows) {
    if (!workflow.root) continue;
    for (const [id, job] of workflow.jobs) {
      if (job.children.has("uses") || job.children.get("timeout-minutes")?.value) continue;
      finding(
        `${workflow.path} (${id})`,
        "carries no job `timeout-minutes` — a hung runner holds it, and every gate waiting on it, for the " +
          "six-hour default",
      );
    }
  }
}

// --- a gate's platforms -----------------------------------------------------------

// A matrix job reaches `needs` as one result and one set of outputs for all of its entries,
// and the result does NOT come out `cancelled` when one entry is cancelled before any runner
// takes it while another passes — a gate then reads a platform that never ran as green.
// GitHub's macOS arm64 queue does exactly that under capacity limits. Entries that differ only
// by shard run on one image; entries that differ by RUNNER are platforms, and each has to be
// its own job, so that its result and its outputs are its own.
// A gate here is any job that runs with `always()` and reads what it waited for — the
// required contexts, and release.yml's `release-gate`, which says whether a tag got a draft
// with installers — in every workflow, not only those a required context lives in.
function checkGateRunners(workflows) {
  for (const workflow of workflows) {
    if (!workflow.root) continue;
    for (const [id, job] of workflow.jobs) {
      if (!/\balways\(\)/.test(conditionText(workflow.root, job) ?? "")) continue;
      for (const dep of listOf(job.children.get("needs"))) {
        const other = workflow.jobs.get(dep);
        if (!other || !hasMatrix(workflow.root, other)) continue;
        const node = other.children.get("runs-on");
        const runsOn = node ? plainText(workflow.root, node).replace(/^runs-on\s*:\s*/, "") : "";
        if (!matrixRunner(runsOn)) continue;
        finding(
          `${workflow.path} (${id})`,
          `\`${dep}\` takes its runner from its matrix (\`runs-on: ${runsOn}\`): an entry cancelled before any runner ` +
            `takes it leaves \`needs.${dep}.result\` passing while another entry passes, so \`${id}\` would pass a ` +
            `platform that never ran. Make each platform a job of its own`,
        );
      }
    }
  }
}

// --- anchors and aliases ---------------------------------------------------------

// The reader takes every value where it is written and resolves no YAML anchor (`&name`),
// alias (`*name`) or merge key (`<<:`), so a runner or a matrix reached through one would be
// judged by a different rule than the same value written out — a gated job could take its
// runner from a matrix under an alias and pass. The workflows use none, and none is allowed:
// a value is written where it is used. Lines inside a block scalar (`run: |`) are a script's,
// not YAML, and are not read; nor is what sits inside `${{ … }}` or a quoted string.
function checkAnchors(workflows) {
  const ANCHOR = /(?:^|[\s[{,])[&*][A-Za-z0-9_-]+(?=[\s,\]}]|$)/;
  const MERGE = /(?:^|[\s{,])<<\s*:/;
  for (const workflow of workflows) {
    const lines = workflow.root?.lines;
    if (!lines) continue;
    let block = null;
    for (const [n, raw] of lines.entries()) {
      const indent = raw.length - raw.trimStart().length;
      if (block !== null && (!raw.trim() || indent > block)) continue;
      block = null;
      const line = stripComment(raw)
        .replace(/\$\{\{.*?\}\}/g, "")
        .replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, '""')
        .trim();
      if (/(?:^|:\s|^-\s)[|>][-+0-9]*$/.test(line)) block = indent;
      if (ANCHOR.test(line) || MERGE.test(line)) {
        finding(
          `${workflow.path}:${n + 1}`,
          "uses a YAML anchor, alias or merge key — the checks here read each value where it is written and " +
            "resolve none, so a value reached through one is not judged by the same rule. Write the value out",
        );
      }
    }
  }
}

// --- the Codecov upload count -----------------------------------------------------

const CODECOV_CONFIG = ".github/codecov.yml";
const CODECOV_ACTION = "codecov/codecov-action";

// How many runs a job's matrix makes: the product of its keys' list lengths, 1 for a job
// with no matrix, and null for a matrix this reader cannot count — an `include` or
// `exclude`, an expression, or a value that is not a plain list.
function combinationsOf(job) {
  // A `strategy:` written inline is a value with no children: nothing here can count it.
  if (job.children.get("strategy")?.value) return null;
  const matrix = job.children.get("strategy")?.children.get("matrix");
  if (!matrix) return 1;
  if (matrix.value || matrix.children.size === 0) return null;
  let count = 1;
  for (const [key, node] of matrix.children) {
    if (key === "include" || key === "exclude") return null;
    if (node.value && !node.value.startsWith("[")) return null;
    if (/[[{]/.test(node.value.slice(1))) return null;
    const values = listOf(node);
    if (!values.length) return null;
    count *= values.length;
  }
  return count;
}

// `codecov.notify.after_n_builds`, or Codecov's own default of 1 when the file or the key
// is absent. `value` is null for a written value that is not a positive whole number.
function afterNBuilds(source) {
  if (source == null) return { value: 1, written: false };
  const node = parse(source).children.get("codecov")?.children.get("notify")?.children.get("after_n_builds");
  if (!node) return { value: 1, written: false };
  const raw = unquote(node.value);
  const value = /^[1-9]\d*$/.test(raw) ? Number(raw) : null;
  return { value, written: true, raw };
}

// Codecov posts its statuses once `after_n_builds` uploads have arrived for a commit, and
// computes them from what has arrived by then. This holds every upload to ONE job, with no
// matrix, that needs every job producing a report; that job to one upload per report those
// jobs produce, one per matrix combination; and `after_n_builds` to that number. A
// matrix leg added without an upload is a report Codecov never sees, an upload with no
// report behind it is one the count waits for and never gets, and an `after_n_builds` below
// the uploads posts a status computed from part of them.
//
// Over every workflow, since an upload from any of them lands on the same commit.
function codecovUploads(workflows) {
  const uploads = [];
  for (const workflow of workflows) {
    if (!workflow.root) continue;
    for (const [id, job] of workflow.jobs) {
      for (const step of stepsOf(workflow.root, job)) {
        if (step.keys.has("uses") && actionOf(step.keys.get("uses")) === CODECOV_ACTION) {
          uploads.push({ workflow, id, job, step });
        }
      }
    }
  }
  return uploads;
}

function checkCodecovUploads(uploads, codecovSource) {
  const builds = afterNBuilds(codecovSource);
  if (builds.value === null) {
    finding(CODECOV_CONFIG, `\`codecov.notify.after_n_builds\` is \`${builds.raw}\`, which is not a count of uploads`);
    return;
  }
  if (!uploads.length) {
    if (builds.written) {
      finding(
        CODECOV_CONFIG,
        `\`codecov.notify.after_n_builds\` waits for ${builds.value} upload(s) and no workflow uploads to Codecov`,
      );
    }
    return;
  }
  const owners = [...new Set(uploads.map(({ workflow, id }) => `${workflow.path} (${id})`))];
  if (owners.length > 1) {
    finding(
      owners[0],
      `Codecov uploads are made from ${owners.join(", ")} — each job uploads as it finishes, so Codecov can ` +
        `post a status from part of the reports. Make every upload from one job that needs every job producing one`,
    );
    return;
  }
  const { workflow, id, job } = uploads[0];
  const where = owners[0];
  if (hasMatrix(workflow.root, job)) {
    finding(
      where,
      "uploads to Codecov from a matrix job — each combination uploads as it finishes, so Codecov can post a " +
        "status from part of the reports. Make the uploads from one job with no matrix",
    );
    return;
  }
  let reports = 0;
  const parts = [];
  for (const need of listOf(job.children.get("needs"))) {
    const producer = workflow.jobs.get(need);
    if (!producer) {
      finding(where, `uploads to Codecov and needs \`${need}\`, which ${workflow.path} does not define`);
      return;
    }
    const combinations = combinationsOf(producer);
    if (combinations === null) {
      finding(
        where,
        `uploads to Codecov and needs \`${need}\`, whose matrix this checker cannot count — write it as keys ` +
          "holding plain lists, with no `include` or `exclude`",
      );
      return;
    }
    reports += combinations;
    parts.push(`${need} ${combinations}`);
  }
  if (uploads.length !== reports) {
    finding(
      where,
      `makes ${uploads.length} Codecov upload(s), but the jobs it needs produce ${reports} report(s) ` +
        `(${parts.join(" + ") || "it needs none"}) — one upload per report, one report per matrix combination`,
    );
  }
  if (uploads.length !== builds.value) {
    const setting = builds.written ? `is ${builds.value}` : "is unset, which Codecov reads as 1";
    finding(
      CODECOV_CONFIG,
      `\`codecov.notify.after_n_builds\` ${setting}, but ${where} makes ${uploads.length} upload(s) — ` +
        "Codecov posts its statuses once that many have arrived, computed from those alone",
    );
  }
}

const DISABLED = /^(false|off|no|n)$/i;

// Whether `.github/codecov.yml` has Codecov post a context: `codecov/<kind>` is the
// `default` status under `coverage.status.<kind>`, and `codecov/<kind>/<name>` the status
// named `<name>`. With no `coverage.status` at all Codecov posts its default `project` and
// `patch` statuses, and `coverage.status.<kind>: true` turns on that kind's default status
// alone. Returns the reason the context is not posted, or null.
function codecovStatusGap(context, codecovSource) {
  const [, kind, name = "default"] = context.split("/");
  const status = codecovSource == null ? null : parse(codecovSource).children.get("coverage")?.children.get("status");
  if (!status) {
    return name === "default" && (kind === "project" || kind === "patch")
      ? null
      : `${CODECOV_CONFIG} defines no \`coverage.status\`, so only the default project and patch statuses are posted`;
  }
  const kindNode = status.children.get(kind);
  if (!kindNode) return `${CODECOV_CONFIG} defines no \`coverage.status.${kind}\``;
  const kindValue = unquote(kindNode.value);
  if (DISABLED.test(kindValue)) {
    return `${CODECOV_CONFIG} turns \`coverage.status.${kind}\` off (\`${kindNode.value}\`)`;
  }
  if (/^true$/i.test(kindValue)) {
    return name === "default"
      ? null
      : `${CODECOV_CONFIG} sets \`coverage.status.${kind}: ${kindNode.value}\`, which turns on the default status alone`;
  }
  if (kindValue.startsWith("{")) {
    return `${CODECOV_CONFIG} writes \`coverage.status.${kind}\` as a flow mapping; write it in block form so this checker can read it`;
  }
  if (kindValue) {
    return `${CODECOV_CONFIG} sets \`coverage.status.${kind}\` to \`${kindNode.value}\`, which is neither a status definition nor \`true\``;
  }
  const statusNode = kindNode.children.get(name);
  if (!statusNode) return `${CODECOV_CONFIG} defines no \`coverage.status.${kind}.${name}\``;
  if (DISABLED.test(unquote(statusNode.value))) {
    return `${CODECOV_CONFIG} turns \`coverage.status.${kind}.${name}\` off (\`${statusNode.value}\`)`;
  }
  return null;
}

// A required context Codecov reports exists on a pull request only once that pull request's
// uploads have arrived and Codecov is configured to post it. So the workflow making the
// uploads triggers on every pull request, the uploading job and every job it waits for,
// transitively, carry no condition but `always()`, and so does each upload step; and
// `.github/codecov.yml` defines that status and leaves it on. A pull request a trigger
// filter or a condition leaves without uploads, or a status the configuration turns off, is
// one whose required context never reports, and that merge waits forever.
function checkCodecovRequired(uploads, contexts, codecovSource) {
  if (!contexts.size) return;
  const names = [...contexts].map((context) => `\`${context}\``).join(", ");
  for (const context of contexts) {
    const gap = codecovStatusGap(context, codecovSource);
    if (gap) finding(MANIFEST, `requires \`${context}\`, but ${gap} — it never reports`);
  }
  if (!uploads.length) {
    finding(MANIFEST, `requires ${names}, but no workflow uploads to Codecov, so it never reports`);
    return;
  }
  for (const { workflow, id, step } of uploads) {
    const cond = unquote(step.keys.get("if") ?? "")
      .replace(/^\$\{\{|\}\}$/g, "")
      .trim();
    if (cond && cond !== "always()") {
      finding(
        `${workflow.path}:${step.line} (${id})`,
        `a Codecov upload carries \`if: ${cond}\` — a pull request the condition skips misses that upload, ` +
          `Codecov waits for it, and required ${names} never reports on it`,
      );
    }
  }
  const owners = new Map();
  for (const { workflow, id } of uploads) owners.set(`${workflow.path} (${id})`, { workflow, id });
  for (const [where, { workflow, id }] of owners) {
    if (!workflow.pullRequest) {
      finding(where, `uploads to Codecov for required ${names}, but ${workflow.path} does not run on pull_request`);
      continue;
    }
    const gaps = triggerGaps(workflow);
    for (const key of gaps.filters) {
      finding(
        where,
        `\`on.pull_request.${key}\` skips the workflow that uploads to Codecov, so required ${names} never reports ` +
          "on an excluded pull request",
      );
    }
    if (gaps.missingTypes.length) {
      finding(
        where,
        `\`on.pull_request.types\` omits ${gaps.missingTypes.join(", ")}, so the head commit that event produces gets ` +
          `no Codecov uploads and required ${names} never reports on it`,
      );
    }
    const visited = new Set();
    const pending = [id];
    while (pending.length) {
      const next = pending.shift();
      if (visited.has(next)) continue;
      visited.add(next);
      const job = workflow.jobs.get(next);
      if (!job) continue;
      const cond = condition(job);
      if (cond !== null && cond !== "always()") {
        finding(
          `${workflow.path} (${next})`,
          `carries \`if: ${cond}\`, and the Codecov uploads in ${where} wait for it — a pull request the condition ` +
            `skips gets no uploads, and required ${names} never reports on it`,
        );
      }
      pending.push(...listOf(job.children.get("needs")));
    }
  }
}

function readCodecovSource() {
  const path = join(ROOT, CODECOV_CONFIG);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

// --- the manifest -------------------------------------------------------------

function readManifestSource() {
  const path = join(ROOT, MANIFEST);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function readManifest(source) {
  codecovContexts = new Set();
  codecovIntegrationId = null;
  if (source === null) {
    finding(MANIFEST, "missing — the list of required contexts has no source of truth");
    return new Set();
  }
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    finding(MANIFEST, `is not readable JSON: ${err.message}`);
    return new Set();
  }
  const contexts = parsed?.contexts;
  if (!Array.isArray(contexts) || contexts.length === 0) {
    finding(MANIFEST, "`contexts` is missing or empty — nothing would be checked");
    return new Set();
  }
  // The app a required check must come from. A ruleset entry matches on the provider as
  // well as the name, so the id is half of what the rule says and cannot be left implicit.
  if (!Number.isInteger(parsed.integration_id) || parsed.integration_id <= 0) {
    finding(
      MANIFEST,
      "`integration_id` is missing or not a positive integer — `--ruleset` cannot check who reports a context",
    );
  }
  integrationId = parsed.integration_id;
  for (const context of contexts) {
    if (typeof context !== "string" || !context.trim()) {
      finding(MANIFEST, `\`${JSON.stringify(context)}\` is not a context name`);
    } else if (context.includes("/")) {
      finding(
        MANIFEST,
        `\`${context}\` looks like a third-party check (Codecov and friends); \`contexts\` only carries contexts a ` +
          "workflow job reports, and a Codecov one goes in `codecov_contexts`",
      );
    }
  }
  const codecov = parsed.codecov_contexts;
  if (codecov !== undefined) {
    if (!Array.isArray(codecov)) {
      finding(MANIFEST, "`codecov_contexts` is not a list");
    } else {
      for (const context of codecov) {
        if (typeof context === "string" && context.startsWith("codecov/")) codecovContexts.add(context);
        else
          finding(MANIFEST, `\`${JSON.stringify(context)}\` in \`codecov_contexts\` is not a context Codecov reports`);
      }
    }
    codecovIntegrationId = parsed.codecov_integration_id ?? null;
    if (codecovContexts.size && !(Number.isInteger(codecovIntegrationId) && codecovIntegrationId > 0)) {
      finding(
        MANIFEST,
        "`codecov_integration_id` is missing or not a positive integer — `--ruleset` cannot check that Codecov reports " +
          "the contexts in `codecov_contexts`",
      );
    }
  }
  return new Set(contexts.filter((context) => typeof context === "string"));
}

// --- the live ruleset (--ruleset) ----------------------------------------------

function gh(args) {
  const run = spawnSync("gh", args, { encoding: "utf8", cwd: ROOT });
  if (run.error || run.status !== 0) {
    throw new Error(`gh ${args.join(" ")} failed: ${(run.stderr || run.error?.message || "").trim()}`);
  }
  return run.stdout.trim();
}

// A ruleset's include / exclude entries are PATTERNS, not names: GitHub matches them
// against the full ref with Ruby's File.fnmatch under File::FNM_PATHNAME. Comparing them
// as strings reads `exclude: ["refs/heads/ma*"]` as excluding nothing, which is the
// direction that reports a governed branch when the branch is in fact exempt.
//
// Every rule below is measured against Ruby rather than assumed, because three of them
// are not what a JavaScript author would write:
//   - `*` and `?` stop at a `/`, and `?` matches one CHARACTER — `release-?` matches
//     `release-🚀`, which a regex without the `u` flag counts as two.
//   - `**` crosses separators only when it is a whole path segment followed by `/`.
//     `qa**/**/*` matches `qa/foo` because the first `**` shares its segment with `qa`
//     and is therefore an ordinary `*`; a trailing `refs/heads/**` is ordinary too, and
//     does not match `refs/heads/a/b`.
//   - a character class does not match the separator either, so `main[/]extra` does NOT
//     match `main/extra`.
// GitHub additionally documents two things as unsupported, and both are refused rather
// than guessed at: `\` is not a quoting character (a backslash is a literal backslash),
// and `[^…]` complements are not supported (`[!…]` is the negation fnmatch defines).
export class PatternError extends Error {}

const literally = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The first `]` closes the class, even immediately: Ruby does NOT read POSIX's
// leading-`]`-is-literal form here, and measuring it is the only way to know — `[]]x`
// matches neither `]x` nor `x`, because `[]` matches nothing and `]x` is then literal.
// `[!]` is the one degenerate form that matches something: a negated empty class, which
// is any single character the separator rule still excludes.
function classEnd(pattern, start) {
  let i = start + 1;
  if (pattern[i] === "!" || pattern[i] === "^") i++;
  for (; i < pattern.length; i++) if (pattern[i] === "]") return i;
  return -1;
}

export function refMatches(pattern, ref) {
  if (pattern === "~ALL" || pattern === "~DEFAULT_BRANCH") return true;
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      const ownSegment = i === 0 || pattern[i - 1] === "/";
      if (ownSegment && pattern[i + 1] === "*" && pattern[i + 2] === "/") {
        out += "(?:[^/]+/)*";
        i += 2;
      } else {
        while (pattern[i + 1] === "*") i++;
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const end = classEnd(pattern, i);
      // An unterminated `[` is not a literal bracket: Ruby matches nothing at all with it,
      // `"a["` included. Reading it as a literal is the natural guess, and it is wrong.
      if (end === -1) return false;
      let body = pattern.slice(i + 1, end);
      if (body.startsWith("^")) {
        throw new PatternError("GitHub documents `[^…]` complements as unsupported");
      }
      const negated = body.startsWith("!");
      if (negated) body = body.slice(1);
      // Guarded rather than rewritten: the separator has to be impossible for both a
      // plain class and a negated one, and a lookahead says that once.
      // A backslash is literal here too, and POSIX lets the body lead with `]`.
      out += `(?!/)[${negated ? "^" : ""}${body.replace(/[\\\]]/g, "\\$&")}]`;
      i = end;
    } else {
      out += literally(ch);
    }
  }
  let expression;
  try {
    // `u` so that `[^/]` and `?` count code points rather than UTF-16 units.
    expression = new RegExp(`^${out}$`, "u");
  } catch (err) {
    throw new PatternError(`it does not compile as a pattern (${err.message})`);
  }
  return expression.test(ref);
}

// The gh half. Everything it learns is handed to compareRulesets, which is where the
// judgement lives and is the half a test can drive.
function readRulesets() {
  let repo;
  let defaultBranch;
  try {
    const view = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"]));
    repo = view.nameWithOwner;
    defaultBranch = view.defaultBranchRef?.name;
  } catch (err) {
    finding("gh", `${err.message}\n    --ruleset needs an authenticated gh with admin rights on the repository`);
    return null;
  }
  if (!defaultBranch) {
    finding("gh", "could not read the repository's default branch — cannot tell which ruleset governs a merge");
    return null;
  }
  let rulesets;
  try {
    rulesets = JSON.parse(gh(["api", `repos/${repo}/rulesets`]));
  } catch (err) {
    finding("gh", err.message);
    return null;
  }
  const active = rulesets.filter((ruleset) => ruleset.target === "branch" && ruleset.enforcement === "active");
  if (!active.length) {
    finding(repo, "no active branch ruleset — nothing is a merge condition");
    return null;
  }
  const details = [];
  for (const summary of active) {
    try {
      details.push(JSON.parse(gh(["api", `repos/${repo}/rulesets/${summary.id}`])));
    } catch (err) {
      finding("gh", err.message);
    }
  }
  return { repo, defaultBranch, details };
}

// Reported per ruleset rather than as one union: two rulesets requiring different sets is
// itself the thing worth seeing. Returns the lines to print; findings go to the list.
function compareRulesets({ repo, defaultBranch, details }, required, integrationId, codecov, codecovId) {
  const notes = [];
  let carrying = 0;
  for (const detail of details) {
    const rule = detail.rules?.find((entry) => entry.type === "required_status_checks");
    if (!rule) {
      notes.push(`    ruleset "${detail.name}": no required status checks`);
      continue;
    }
    const where = `ruleset "${detail.name}"`;
    // Which refs a ruleset governs is as load-bearing as what it requires. A rule aimed at
    // some other branch pattern satisfies every comparison below while leaving the branch
    // that matters ungated — so it is not counted as carrying anything.
    const refName = detail.conditions?.ref_name ?? {};
    const include = refName.include ?? [];
    const exclude = refName.exclude ?? [];
    // Every entry is evaluated, not just up to the first match: a pattern this checker
    // cannot decide has to be named even when something before it already answered.
    let undecidable = null;
    const governs = (ref) => {
      try {
        return refMatches(ref, `refs/heads/${defaultBranch}`);
      } catch (err) {
        undecidable ??= `\`${ref}\` — ${err.message}`;
        return false;
      }
    };
    const covers = include.map(governs).some(Boolean) && !exclude.map(governs).some(Boolean);
    if (undecidable) {
      finding(
        where,
        `carries a ref pattern this checker will not guess at: ${undecidable}. Decide by hand whether it governs ` +
          `${defaultBranch}, or write the condition in a form fnmatch defines`,
      );
      continue;
    }
    if (!covers) {
      finding(
        where,
        `requires ${rule.parameters?.required_status_checks?.length ?? 0} status check(s) but does not govern ` +
          `${defaultBranch} (include: ${include.join(", ") || "none"}; exclude: ${exclude.join(", ") || "none"}) — ` +
          `a merge to ${defaultBranch} waits for none of them`,
      );
      continue;
    }
    carrying++;
    const entries = rule.parameters?.required_status_checks ?? [];
    const live = new Map(entries.map((check) => [check.context, check.integration_id]));
    for (const [context, appId] of live) {
      const fromCodecov = codecov.has(context);
      if (!required.has(context) && !fromCodecov) {
        finding(where, `requires \`${context}\`, which ${MANIFEST} does not list — nothing checks that it can report`);
        continue;
      }
      const expected = fromCodecov ? codecovId : integrationId;
      const provider = fromCodecov ? "Codecov" : "GitHub Actions";
      const reporter = fromCodecov ? "Codecov" : "a workflow job";
      // A name alone is not the rule. An entry pinned to the wrong app is satisfied by
      // nothing this repository can produce — the check goes green and the merge stays
      // blocked, with the two halves of the reason in different places. An entry pinned to
      // no app is the opposite hazard and quieter: any app reporting that name counts.
      if (appId === undefined || appId === null) {
        finding(
          where,
          `requires \`${context}\` from any provider — pin \`integration_id\` to ${expected} so only ${provider} can satisfy it`,
        );
      } else if (expected !== null && appId !== expected) {
        finding(
          where,
          `requires \`${context}\` from app ${appId}, but ${reporter} reports it as app ${expected} — that rule can never be satisfied`,
        );
      }
    }
    for (const context of [...required, ...codecov]) {
      if (!live.has(context)) {
        finding(where, `does not require \`${context}\`, which ${MANIFEST} lists`);
      }
    }
    notes.push(`    ${where}: ${live.size} required context(s)`);
  }
  if (!carrying) finding(repo, "no active branch ruleset requires any status check");
  return notes;
}

// --- one run ---------------------------------------------------------------------

// The whole judgement, with every read already done by the caller. The CLI below is the
// only thing that touches the filesystem or gh; this is what scripts/check-merge-gates.test.mjs
// drives, so the tests exercise the composition and not a paraphrase of it.
export function inspect({ workflowSources, manifestSource, codecovSource = null, ruleset = null }) {
  findings.length = 0;
  const required = readManifest(manifestSource);
  const workflows = readWorkflows(workflowSources);
  const seen = checkWorkflows(workflows, required);
  checkPreconditionChains(workflows);
  checkPullRequestFieldConsumers(workflows);
  checkStepBounds(workflows);
  checkJobBounds(workflows);
  checkGateRunners(workflows);
  checkAnchors(workflows);
  const uploads = codecovUploads(workflows);
  checkCodecovUploads(uploads, codecovSource);
  checkCodecovRequired(uploads, codecovContexts, codecovSource);
  const notes = ruleset ? compareRulesets(ruleset, required, integrationId, codecovContexts, codecovIntegrationId) : [];
  return { findings: findings.slice(), required, codecov: codecovContexts, workflows, seen, notes };
}

// --- the command -----------------------------------------------------------------

// Guarded so the module can be imported by a test without running: everything above is
// pure or explicitly the gh half, and only this part reads the tree and exits.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const argv = process.argv.slice(2);
  const hook = argv.includes("--hook");

  if (hook) {
    let file;
    try {
      file = JSON.parse(readFileSync(0, "utf8"))?.tool_input?.file_path;
    } catch {
      process.exit(0);
    }
    const rel = (file ?? "").split("\\").join("/");
    const relevant =
      /\.github\/workflows\/[^/]+\.ya?ml$/.test(rel) || rel.endsWith(MANIFEST) || rel.endsWith(CODECOV_CONFIG);
    if (!relevant) process.exit(0);
  }

  const manifestSource = readManifestSource();
  const workflowSources = readWorkflowSources();
  const codecovSource = readCodecovSource();
  // Read before inspect(), which clears the list — so a gh failure is carried across and
  // reported alongside the rest rather than being dropped by the reset.
  const ruleset = argv.includes("--ruleset") ? readRulesets() : null;
  const pending = findings.slice();
  const run = inspect({ workflowSources, manifestSource, codecovSource, ruleset });
  const all = [...pending, ...run.findings];

  if (all.length) {
    for (const message of all) console.error(message);
    console.error(`\n${all.length} finding(s)`);
    process.exit(hook ? 2 : 1);
  }
  if (hook) process.exit(0);

  for (const note of run.notes) console.log(note);
  // The pull-request workflows that contribute nothing are named, not counted: a workflow
  // whose result no one has to wait for is a decision, and it should be readable as one.
  const prWorkflows = run.workflows.filter((workflow) => workflow.pullRequest);
  const silent = prWorkflows.filter((workflow) => ![...run.seen.values()].includes(workflow.path));
  console.log(
    `OK: ${run.required.size + run.codecov.size} required context(s) over ${prWorkflows.length} pull-request ` +
      `workflow(s), all reportable on every pull request; declared preconditions, step bounds and the Codecov ` +
      `upload count hold across ${run.workflows.length} workflow(s)`,
  );
  for (const [context, path] of run.seen) console.log(`    ${context} <- ${path}`);
  for (const context of run.codecov) console.log(`    ${context} <- Codecov, from the uploads`);
  if (silent.length) console.log(`    advisory only (no required context): ${silent.map((w) => w.path).join(", ")}`);
}

# AGENTS.md — urx-router

## Overview

Routing planning tool for the YAMAHA URX22 / URX44 / URX44V. Based on the official block diagram,
it visualizes inputs/outputs, mixer buses, and output patches as an SVG node graph, constrained so that
**only connectable routes** can be wired. Plans are saved as JSON and exported as images. Device writes
and Live sync are always enabled in the desktop build (vd protocol, `src/core/control/`).

## Primary sources

- Block diagram (`MWEM-D0`): <https://download.yamaha.com/download/files/2927153/>
- User guide (HTML): <https://manual.yamaha.com/audio/music_audio_production/urx44_urx22/ug/en-US/>
- Official control software: TOOLS for MGX / URX (the control-protocol analysis source behind `src/core/control/`; analysis complete)

**Where the line is.** Observing the protocol from outside — sending a request and recording what comes back — is the permitted route, and it is what all of `src/core/control/` stands on. **Reading a distributed binary is not.** Do not analyze the bundled firmware image or an application binary, and do not propose it, even when a missing enum label, string table or value catalogue makes it the obvious next step; fill those from device observation instead (write, then confirm on the LCD; notify reverse-mapping; snapshot diff) and from the primary sources above. Data already obtained the other way stays where it is, but **its provenance is written in no document, public or private** — which means it has to be kept in a form justifiable from hardware evidence alone, and re-verified that way.

## Tech stack

- Tauri 2 (desktop shell; Windows 11 / Apple silicon macOS)
- TypeScript + Vite (frontend)
- Rendering is plain SVG. **Zero runtime external dependencies**: no npm packages or CDNs in the runtime from outside github.com/semnil. The web layer's runtime dependencies are semnil's own, and so is the transport crate the shell's device link runs on. They come from two git submodules: `vendor/urx-lcd-sim` (the LCD simulator the SIM view mounts) and `vendor/urx-device` (the web layer's control package and that transport crate). Before adding a dependency or moving a submodule, read `docs/{en,ja}/architecture.md` "Build and distribution": Dependabot moves the first; the second moves only to a published release, in an adoption pull request

## Structure

**What each file is for, and why it is shaped the way it is, lives in `docs/{en,ja}/architecture.md` "Source layout"**, the layer an edit goes to when the behaviour changes. This is the map.

- `src/main.ts` — app entry. Wires models/core/ui/i18n together
- `src/models/` — device definitions: the model builder, the URX22/44/44V registry, the new-plan seed
- `src/core/` — logic with no DOM (plan state and codecs, undo history, load validation, constraints, meters, storage, the shell bridge); `midi/` is external MIDI control (desktop only), `control/` live device control (vd protocol)
- `src/ui/` — presentation (node graph, CONSOLE, Inspector, tuning screens, undo / redo, MIDI surfaces, modals, SIM view)
- `src/midi-window.ts` — entry of the MIDI control window, a view with no plan of its own, which must never open a MIDI input port
- `src/app/` — the entry's non-wiring parts, lifted out of `main.ts` so each is drivable without booting the app
- `src/i18n/` — i18n for the app UI: `en.ts` the baseline, `ja.ts` the translation, `index.ts` the runtime language switch (`core/*` is language-independent)
- `src-tauri/` — Rust shell: webview host, file IO, the `vd_*` and `midi_*` commands, window geometry, the one-instance lock, the idle-sleep hold, the macOS Edit menu
- `docs/en/` + `docs/ja/` — each document says at its top what it holds; `device-model.md` grounds the routing rules. Keep English and Japanese in sync
- **Records of decisions are not kept in this repository.** What was decided, why, what was turned down, what would reopen it, who decided and when, and how a review went live in the private notes (`reference/docs/decisions/`); read the subject's record there before reopening anything in it. The documents, comments, commit messages and pull request bodies here state the finalized spec as the current state, and nothing of its history
- The private notes — a separate private repository, not part of this public one, holding the investigation material this project draws on: primary sources, protocol notes and device probes. A checkout of it may sit inside this one as `reference/`, where it is ignored (`.gitignore`)
- `e2e/race/` — the live-sync race harness (`docs/{en,ja}/live-race-harness.md`)
- `scripts/` — the repository's tooling: checks, hooks, generators, benches

## Development

```sh
git submodule update --init   # both vendor/ submodules are empty in a fresh clone or worktree; run before pnpm install and cargo
pnpm install
pnpm build:common # urx-device's control package; every build, dev and test script below runs it first
pnpm dev          # browser http://localhost:5173 (no Rust required)
pnpm tauri dev    # desktop app (Rust required; install via rustup if missing)
pnpm build        # tsc --noEmit + vite build
pnpm build:demo   # browser demo build (excludes save/image export)
pnpm build:trace  # the bundle with the trace probe, into dist-trace/
pnpm preview      # serve the built dist/ on 4173
pnpm e2e:serve    # what playwright.config.ts launches on 4173
pnpm e2e:serve:trace # the same for dist-trace/ on 4174
pnpm e2e:worktree # the suite in a throwaway worktree on its own port pair
pnpm sync:merged  # after a merge (Conventions). Reports; `--apply` acts
pnpm test         # vitest: the unit suite, the app entry, the contract and pin tests docs/{en,ja}/reusable-assets.md lists, and scripts/**/*.test.mjs
pnpm test:coverage # the same unit suite with V8 coverage; writes coverage/lcov.info for Codecov
pnpm typecheck:e2e # type-checks e2e/ + the root config .ts
pnpm test:e2e     # every Playwright project at once
pnpm test:e2e:app # the ordinary tier: e2e/*.spec.ts in Chromium
pnpm test:e2e:app:webkit # its @webkit-tagged cases in WebKit
pnpm test:e2e:coverage # the ordinary tier with V8 coverage, into coverage/e2e/lcov.info
pnpm test:e2e:race        # --project=race: the race harness (e2e/race). `--shard=1/3` splits it, NO `--` before it; not CI's shard k
pnpm test:e2e:race:webkit # its @webkit-tagged cases in WebKit
pnpm format       # Prettier --write (Conventions)
pnpm check:md     # Markdown table integrity
pnpm check:assets # the asset index and docs/{en,ja} vs the repo, in both directions
pnpm check:comments # no source comment records where a fact CAME FROM: a `(measured)` appositive, a sentence naming the method, a capture date; per-file ceiling in scripts/comment-provenance-baseline.json
pnpm check:pr-assumptions # the PR body's assumptions field (`PR_BODY` or `--file <path>`): every item tagged and settled under a `Result` entry
pnpm check:gates  # what a merge waits for; `--ruleset` diffs the live ruleset (admin `gh`)
pnpm check:skips  # every permanently skipped race case is registered in e2e/race/skip-ledger.json
pnpm check:platform "<binary>" # macOS only: the platform version a built Mach-O records
pnpm verify:release-draft # a release draft's updater manifest; arguments in architecture.md "Build and distribution"
pnpm bench:meters # CONSOLE render bench in Playwright WebKit
cargo test --manifest-path src-tauri/Cargo.toml  # the shell's own tests — `cargo check` does NOT compile #[cfg(test)]
cargo fmt --manifest-path src-tauri/Cargo.toml   # the Rust half of the `format` check — nothing applies it for you (Conventions)
pnpm clean        # remove the build outputs and caches
pnpm reset:storage # clear the dev app's (browser) localStorage
```

**Where the detail is.** The procedures around these commands — resetting the dev app's stored state, what a launch flag prints, whether the dev app is up, stale caches, the E2E ports, `pnpm e2e:worktree`, the post-merge cleanup — are in `docs/{en,ja}/local-runs.md`; what each check and test tier holds, and why it is shaped that way, is in `docs/{en,ja}/repository-checks.md`. Read the section for a check before changing the check, its pins or its hook.

**Launch flags**: `pnpm tauri dev -- -- --self-test` and `-- -- --prepare-modified` run headless and **write to the connected unit**; `--model <id>` aims them at a model other than the plan's. `-- -- --reset-storage` clears the stored state. **The two that write run only at a start with experimental mode on** (Preferences → Experimental features → Enable, in the profile it starts with) **and after the first-run consent gate is accepted**; without them nothing is written. **Do not edit sources while a run is writing** (the global `CLAUDE.md` owns the rule): an HMR reload ends the run in flight, and a sweep killed before its restore leaves the unit perturbed, unrecoverably. Let the run end, then stop the app before editing. A packaged build's form, and what reaches the terminal: `docs/{en,ja}/local-runs.md` "Launch flags against the unit: what reaches the terminal".

**One instance of the app runs at a time**, the installed app included: quit the other one before `pnpm tauri dev` or a launch-flag run, or the start exits with status 1. An installed version from before the instance lock refuses nothing, so quit it by hand first (`docs/{en,ja}/architecture.md` "One running instance").

**The dev app being up is a process, not a log line.** Ask `node scripts/check-startup-wait.mjs --pid <tree>`, with `--wait`, run in the background, to wait for it. Never wait on the dev server's log or `pgrep -f` the binary — a `PreToolUse` hook refuses both. Its exit codes, and why: `docs/{en,ja}/local-runs.md` "Whether the dev app is up".

Node in the range `package.json` `engines` declares is required. Why that range and `src-tauri/Cargo.toml`'s `rust-version`, the tests that hold them, and the browser floor: `docs/{en,ja}/architecture.md` "Tech stack and rationale".

E2E runs against a production build served on port 4173 (the `race` / `race-webkit` projects against a trace build on 4174), and a server left on either port — a `pnpm preview`, or a **second checkout's** run — is reused as-is, silently testing the wrong bundle. Stop it first (`docs/{en,ja}/local-runs.md` "Finding a server left on an E2E port"); a second checkout runs `pnpm e2e:worktree`.

**Stopping a process follows the rule in the global `CLAUDE.md`** (ownership read from `ps` / `lsof`, then the PID). What a pattern catches here: `pkill -f "playwright test"` matches another checkout's run, a wide `pkill -f vite` matches the operator's own `pnpm tauri dev`.

The version lives in `package.json` alone. A version bump touches that one file, **in a pull request that carries nothing else** (`chore(release): X.Y.Z`; the global rules' `start-here.md`). **Merging that PR is the release, and nothing else is.** **A fix never rides on the bump**; when the bump's checks go red on something already on main, follow the order in `docs/{en,ja}/architecture.md` "How a release fires". **A person publishes the draft Release** (the global rules' `rules-ci.md`); automating the publish means giving `pages.yml` an explicit dispatch in the same change. Before touching `tag-release.yml`, `release.yml` or `pages.yml`, read that section and "Browser demo (GitHub Pages)".

**The report of a local verification names every run a pull request is gated on, as run or as left out**: `pnpm test`, `pnpm test:e2e:app`, `pnpm test:e2e:app:webkit`, `pnpm test:e2e:race`, `pnpm test:e2e:race:webkit` and `cargo test`, with `pnpm build`, `pnpm typecheck:e2e`, `pnpm format` + `cargo fmt` (no diff), `pnpm check:skips`, `pnpm check:md`, `pnpm check:assets`, `pnpm check:gates`, `pnpm check:comments` and `pnpm check:pr-assumptions` beside them. The two race tiers are the long ones.

**What a merge waits for** is `.github/required-checks.json`, the only copy outside GitHub's settings; `pnpm check:gates --ruleset` is the only comparison. **Before changing a workflow, read `docs/{en,ja}/architecture.md` "Build and distribution", with its "What a merge waits for" and "Time bounds on jobs and fetches"**, and the global rules' `tools-ci-github.md` and `rules-ci.md`; the change keeps every rule there (triggers, gates, no write to a pull request's branch, time bounds, action pins, Codecov contexts, the merge queue's trigger). Run `pnpm check:gates` after it.

## Reusable assets

**Nothing needs to be built again.** Before writing or changing a test, harness, probe, generator or fixture, before reading the real webview from outside, before retaking the documentation screenshots, regenerating the app icon or the shard weights, benchmarking the CONSOLE or validating a plan outside the app, and when a vitest worker dies without naming its test file, read `docs/{en,ja}/reusable-assets.md` "The asset index" — what the repository already carries, when to reach for each, the command that runs it, and the rules for using it (the one way to choose a `<select>` option, to change a value on the stubbed unit's panel, to wait for an answer). `pnpm check:assets` holds its English table to the tree both ways: adding, renaming or removing an asset edits its row there, and the Japanese row with it. Extend a fixture rather than forking it; add a case to a contract or pin test rather than a new test file. After adding a public call to a fixture, compare its row with it by hand.

## Conventions

- **Layers** (the one-layer rule in the global rules' `rules-documents.md`): the global rules — `~/.claude/CLAUDE.md` and the documents under `~/.claude/docs/` it points to — are the source of truth wherever this file declares no override; **this file** owns this repository's process rules and its overrides of the global rules; `docs/{en,ja}/` own anything that is really a statement about how the software behaves
- **Required**: run `pnpm format` (+ `cargo fmt` for Rust changes) before committing. CI verifies the formatting and never writes it, and a merge waits for that check. The file list is the one `check:comments` scans, so neither is narrowed alone, and YAML is left out: reformatting it would be the formatting-only diff the global rules' `rules-coding.md` forbids. **Measure before quoting a conformance claim**: away from this tree Prettier defaults to `printWidth` 80. Why: `docs/{en,ja}/repository-checks.md` "`pnpm format`"
- A note pasted between rows of a Markdown table ends it (the global rules' `rules-documents.md`); **restate the header + separator row** to resume the table. `pnpm check:md` and the edit-time hook (`scripts/md-hook.sh`, which finds node through `scripts/hook-node.sh`) catch it (`docs/{en,ja}/repository-checks.md` "The edit-time hooks")
- **Every string in `src/i18n/en.ts` carries one of three markers, and `Messages` is derived from them** — `dev()` a control reproduced from one of the unit's own screens, `fixed()` identical for a reason that is not the device, `tr()` this app's own copy. No check can tell whether the choice is true, so the author states it in the PR. How the markers work, and which rows are the unit's: architecture.md "Localization (i18n)"
- **Override of the language rule in the global rules' `rules-documents.md`**: English is the base language of this repository's documents. This file is written entirely in English and has no Japanese counterpart; every document written for readers keeps its English text at its own path and its Japanese counterpart in a separate file beside it — `README.ja.md`, `CONTRIBUTING.ja.md`, `SECURITY.ja.md` and `CODE_OF_CONDUCT.ja.md` next to their English files, `docs/ja/` next to `docs/en/` — kept section for section and cross-linked at the top
- **When changing routing rules, keep `docs/{en,ja}/device-model.md` and `src/models/` in sync** (the official block diagram is the primary source). After changing `src/models/`, also regenerate the data bundled with the `urx-routing-planner` skill via `UPDATE_SKILL=1 pnpm test skill-export` and commit it. Before changing `plan_tool.py` or the `?plan=` link format, read `docs/{en,ja}/repository-checks.md` "What no check covers: the skill's hand-written half": a rule the tool needs is generated rather than transcribed, and both ends of the link format change together
- **The skill's hand-written half goes stale in silence.** Update `SKILL.md`, `references/plan-schema.md` and `references/device-apply.md` inside the same change as any of these: the plan document's shape; a new `NodeParams` key; a claim about a parameter's stability; the load-time gates `plan_tool.py` mirrors; the write UX; "available in a future release" wording (the same section has what each covers)
- **The skill's two manifests are versioned by hand and nothing reads them**: bump `version` in `.claude-plugin/marketplace.json` and the skill's `.claude-plugin/plugin.json` in the same change that alters `SKILL.md`, `references/` or `scripts/`
- Keep the theme palettes in sync between the CSS variables in `src/style.css` and `PALETTES` in `src/ui/graph.ts` — architecture.md "Display themes" enumerates what has to correspond; `pnpm test palette.contract` holds the pairs
- **The design system — every token, component recipe, canvas constant and copy rule, rendered as live specimens in the app's own CSS — is a Claude artifact, not a repository document** (its link is kept in the private notes, since this repository is public and the artifact is not). It is a *copy*: `src/style.css` and `src/ui/graph.ts` stay the source of truth, so a token or recipe change has to reach the artifact in the same change or it goes stale in silence. Read it before adding a surface, and before inventing a button / chip / fader / modal that an existing recipe already covers
- **Documentation writes no control-protocol parameter number and no raw value** — the documents under `docs/`, this file and the READMEs. It names an item the way the unit's screen, its user guide or the app's UI names it, and where the unit gives the item no name it says what the item does. The numbers are written in the source, with its tests and comments; the bundled skill's description of the plan file's own shape is outside this rule. Routing rules and the level_gain grid may be written in the documentation. It extends the rule in the global rules' `start-here.md` that keeps real identifiers out of public documents
- **Write only confirmed parameters — confirmed means verified on the unit itself**, by writing a value and reading the result back from the hardware, not inferred from a static descriptor and not read off a broker dump (why: architecture.md "Source layout", `params.ts`). Never add a speculative address to `params.ts`
- **The URX44 is not available for measurement**: a fact confirmed on the URX44V is assumed for it and marked unconfirmed there
- **A claim that acquires a "provided that" is a new verification item, from the moment the clause appears** (the global rules' `rules-coding.md` owns the rule: measure every item that can be measured, then raise the rest to the operator with what would settle it, within the session). `UNVERIFIED_MAPPINGS` in `src/core/control/translate.ts` registers each guess for the self-test (architecture.md "Source layout", `selftest.ts`); an entry settles nothing — a verdict is a measured result, and the item stays undecided until the operator has answered it
- **When adding features or changing the UI, add E2E coverage to `e2e/*.spec.ts`**, with the proof the global rules' `rules-verification-testing.md` asks for (the new case fails on the commit before the change; a guard fails under mutation) from a local run of those cases — the rest of the ordinary tier is the pull request's own CI. **A LAYOUT invariant (a constrained window still holds its layout) is tagged `@webkit` as well**. **`race-required` being green does not say the harness ran** — `detect`'s log does. Which pull requests run it, how to pull its verdict forward and what `pnpm check:skips` catches: `docs/{en,ja}/live-race-harness.md` "Where each tier runs"
- **`src/core/` does not import `package.json`**: a core module that needs a value from it is handed it as an argument by the shell side (why: architecture.md "Source layout", `link-stats.ts`)
- An item only the other checkout can settle is handed over as the global rules' `rules-coding.md` describes: only the change that waits goes on its own branch and pull request, whose body carries a procedure that can be run on its own and how to read its result, and it stays open until the result is in
- **Every dialog, window, menu and popover shows everything its messages say it does, and that stays at 100%.** Adding a message obliges some surface to display it, or one of the four escapes written down in `e2e/inventory.spec.ts` (`elsewhere`, `neverShown`, `viaAttribute`, `composed`); `OUT_OF_SCOPE` grows under the exclusion-list rule in the global rules' `rules-verification-testing.md` (`docs/{en,ja}/repository-checks.md` "The displayed-item inventory")
- `*.audit.test.ts` (`src/core`, `src/core/control`, `src/core/midi`, `src/models`) pin current behavior found during robustness audits (`AUDIT:` comments). When intentionally changing that behavior, rewrite the matching audit test as a set — do not delete it or leave it failing — so the pin tracks the fix
- **On the device link, a failed operation aborts the whole operation**; everything outside that link — MIDI feedback, port restore, file IO — keeps the softer rule of salvaging what can be salvaged, but never in silence. The call sites, the read paths that draw the line differently, and the **four permanent exceptions** are in architecture.md "Aborting on failure". Read that exception list before proposing one: all four are closed decisions
- Where a setting change makes the **device itself** switch what a value reflects, let it: subscribe or read, and do not model the switch in the app. Implement follow only where the device does not — and decide which of the two cases applies by **measuring** the change's effect on the *other* params and readouts, especially those downstream of the one being operated, before writing either. The two cases, why they must not be conflated, and the worked examples are in architecture.md "What the app models, and what it leaves to the unit"
- **A write is refused only for a reason the unit or the operator gives**: where the unit cannot take the value or does not offer it, or where the operator has decided that two writers must not meet. A restriction with neither basis is a defect (architecture.md "Live control connection", "SIM view (the unit's LCD)")
- Commits follow Conventional Commits. Their language, and who decides commit / push / PR / merge, are in the global `CLAUDE.md`
- **The release notes are generated from the merged pull request titles** — `scripts/assemble-release-draft.mjs` creates the draft with `generate_release_notes: true` — and this repository carries no changelog file. A PR title is therefore user-facing text on the Release page, not only an internal convention
- **A pull request body follows `.github/PULL_REQUEST_TEMPLATE.md`.** `gh pr create --body` / `--body-file` **replace** the template, so reproduce its sections; how its boxes and its hardware line are filled is in `docs/{en,ja}/repository-checks.md` "`pnpm check:pr-assumptions`". **The assumptions field is answered, never used to defer**: each item opens with `[hardware]` / `[operator]` / `[other-checkout]`, is settled with the operator before the pull request is opened unless the operator explicitly instructed opening it with the item open (the global rules' `rules-coding.md`), and carries a `Result` entry stating the measured fact or the spec it came to, or a `Left open` entry saying what stays open — never who decided or when, nor their words
- **A change that adds a row or a toggle to a panel runs the whole of `pnpm test:e2e:app` before the pull request**, not the specs of the feature alone. A spec elsewhere can depend on the order of a panel's rows: `e2e/nodeoff.spec.ts` expects the first toggle in the inspector to be Channel ON.
- **A pull request that changes behaviour the race harness pins runs those race specs before it is opened.** Search `e2e/race/` for the name of the control or parameter the change touches, and for the observables the changed rule acts on — the undo depth, the nothing-to-undo answer, a comment stating that the history is reset — and run each spec that matches with `pnpm e2e:worktree -- --project=race <spec>`. After rewriting a pin, put the old behaviour back once and see the case fail. The race job is not part of the ordinary tier, so a run of `pnpm test:e2e:app` does not show these
- **Once a pull request merges, the cleanup in the global rules' `start-here.md` applies**, and `pnpm sync:merged` is its three steps — worktree, branch, default branch — under one command. Run it from the checkout that holds the default branch, from a shell whose working directory is outside it: `pnpm -C <that checkout> sync:merged --apply`. Before removing by hand a worktree it kept, sort it by what it holds (`docs/{en,ja}/local-runs.md` "After a merge: `pnpm sync:merged`"); **on Windows, unlink a linked `node_modules` first**: Git for Windows deletes through a junction

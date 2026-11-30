// The pull request template's assumptions field, held to what it is for.
//
// The field declares what a change RESTS on and nobody has observed. What it must not
// hold is an observation this side could have taken: writing one there reads as a
// declaration and merges as a resolution, and the body is gone from view the moment it
// does — a reader looking for the item afterwards has the repository, and the body is
// outside it.
//
// The two are hard to separate in prose and easy to separate by DECLARATION, which is
// what this asks for: an assumption names the external thing its observation needs —
// `[hardware]` a reading off the unit, `[operator]` their own hands, eyes or cursor,
// `[other-checkout]` the machine this one is not. An item that needs none of the three
// has no tag to write, so leaving it in the field is a false statement rather than a
// silence. Whether a tag is TRUE is a judgement, the same way the message catalog's
// dev/fixed/tr markers are: this asks that one was made.
//
// A tagged item is settled before the pull request is opened, so each one carries what settled it
// as an entry under it: a `Result` entry stating the measured fact or the spec it came to, or —
// where it is opened with the item still open — a `Left open` entry saying what stays open. Who
// decided and when is not written in the body. A tagged item with neither is a deferral the tag
// only describes.
//
// Narrow on purpose. What it reads is what someone WROTE — the items under the field, and
// an answer separated from the label by a colon — and not the tick beside it, which is
// independent of them. "none" is the answer the template already offers, an untouched
// template lists nothing, and a body carrying no such field at all — an external
// contributor writing their own — is not this check's business.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The three external dependencies an observation can have. */
const TAGS = ["[hardware]", "[operator]", "[other-checkout]"];

/** The field's own label, matched from its start so the trailing guidance can change.
 *  The tick is matched but NOT consulted: what someone wrote and whether they ticked the
 *  box beside it are independent, and reading the tick as the question let a field listing
 *  an untagged item pass on a box nobody had ticked. */
const LABEL = /^- \[[ xX]\]\s*Assumptions this PR rests on/;

/** An answer that claims nothing. */
const EMPTY = /^(none|none\.|無し|なし)$/i;

/** The sub-entry that says how a tagged item was settled, read from its start. */
// The older label is matched whole ahead of the newer, so none of its words is read as an answer.
const SETTLED = /^(result|left open by the operator|left open)\b/i;

/**
 * The assumption items a body lists, or null when the field is absent altogether. An item
 * is a nested list entry under the field; a field answered on its own line carries that
 * answer as one item, which is what the trailing colon separates from the label. The
 * template's own line ends without one, so an untouched template lists nothing.
 */
export function assumptionItems(body) {
  const entries = assumptionEntries(body);
  return entries === null ? null : entries.map((e) => e.text);
}

/** The same items, each with the first line of every sub-entry written under it. */
export function assumptionEntries(body) {
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((l) => LABEL.test(l));
  if (at < 0) return null;

  // The block runs to the next top-level list item or heading: the field is the last
  // entry of its list, so its continuation is everything indented under it.
  const block = [];
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^(#{1,6} |- \[[ xX]\]|<!--)/.test(l)) break;
    block.push(l);
  }

  // Items are delimited the way CommonMark delimits list items: an entry belongs to the item
  // above it only when it starts at or past the column where that item's text starts — a
  // result written under an item once it settles, with or without a blank line before it.
  // An entry indented less is an item of its own, however few columns separate the two.
  // What follows an item's first sub-entry is not read for the item's tag, so a tag in a
  // sub-entry does not vouch for an untagged item.
  const items = [];
  let current = null;
  let contentCol = 0;
  let inSub = false;
  let afterBlank = false;
  let subs = [];
  let subCol = 0;
  let subOpen = false;
  const end = () => {
    if (current !== null) items.push({ text: current, subs });
    current = null;
    subs = [];
    inSub = false;
  };
  for (const l of block) {
    if (!l.trim()) {
      afterBlank = true;
      continue;
    }
    const indent = /^\s*/.exec(l)[0].length;
    const nested = /^(\s+)([-*+]\s+|\d{1,9}[.)]\s+)(.*)$/.exec(l);
    const blank = afterBlank;
    afterBlank = false;
    if (current !== null && indent >= contentCol) {
      // Inside the current item: a sub-entry, or a paragraph of the item's own.
      // A line continues the last sub-entry when it follows it directly, or, after a blank
      // line, when it starts at that entry's text column. A paragraph left of that column
      // after a blank line is the item's own, and so is every line it wraps onto.
      if (nested) {
        inSub = true;
        subOpen = true;
        subs.push(nested[3]);
        subCol = nested[1].length + nested[2].length;
      } else if (!inSub) current += ` ${l.trim()}`;
      else if (blank && indent < subCol) subOpen = false;
      else if (subOpen || indent >= subCol) {
        subOpen = true;
        subs[subs.length - 1] += ` ${l.trim()}`;
      }
    } else if (nested) {
      end();
      current = nested[3];
      contentCol = nested[1].length + nested[2].length;
    } else if (blank) {
      // Prose after a blank line, written left of the item's text, belongs to the field
      // and not to its last entry — without this, a note after the list is read as part
      // of whatever item happened to come before it.
      end();
    } else if (current !== null && !inSub) {
      current += ` ${l.trim()}`;
    }
  }
  end();

  // An answer written on the label's own line, which a COLON separates from the label.
  // Taken from anything after the label instead, the template's own trailing wording read
  // as an answer and an untouched template was a finding.
  const colon = lines[at].indexOf(":");
  const inline = colon < 0 ? "" : lines[at].slice(colon + 1).trim();
  if (inline) items.unshift({ text: inline, subs: [] });
  return items;
}

/** Markup a writer may put around a word, removed before the word is compared. */
const bareText = (s) => s.replace(/[*_~`]/g, "").trim();

const isTagged = (item) => TAGS.some((t) => item.toLowerCase().includes(t));

/** Whether a sub-entry is a settlement label with something written after it. The label, a
 *  parenthesised qualifier and the colon are the template of an answer, not the answer. */
const settles = (sub) => {
  const bare = bareText(sub);
  if (!SETTLED.test(bare)) return false;
  return bare.replace(SETTLED, "").replace(/^\s*(\([^)]*\))?\s*:?\s*/, "") !== "";
};

/** Every tagged assumption with no entry under it saying how it was settled, in order. */
export function unsettled(body) {
  const entries = assumptionEntries(body);
  if (entries === null) return [];
  return entries.filter((e) => isTagged(e.text) && !e.subs.some(settles)).map((e) => e.text);
}

/** Every listed assumption that names none of the three, in the order they appear. */
export function untagged(body) {
  const items = assumptionItems(body);
  if (items === null) return [];
  const text = items
    .join(" ")
    .replace(/[*_~`]/g, "")
    .trim();
  if (!items.length || EMPTY.test(text)) return [];
  return items.filter((item) => {
    const bare = item.replace(/[*_~`]/g, "").trim();
    if (EMPTY.test(bare)) return false;
    return !isTagged(item);
  });
}

function main() {
  const argv = process.argv.slice(2);
  const fileAt = argv.indexOf("--file");
  if (fileAt >= 0 && !argv[fileAt + 1]) {
    console.error("--file needs a path");
    process.exitCode = 1;
    return;
  }
  // Told NOTHING is not the same as being handed an empty body. The second is a pull
  // request whose author wrote none, and claims nothing; the first is a run that would
  // otherwise print a verdict having read no body at all — which is what a contributor
  // running the command out of a document takes for an answer about the body they are
  // about to write.
  if (fileAt < 0 && process.env.PR_BODY === undefined) {
    console.error(
      "no body to read. Pass `--file <path>` with the body you are about to submit, " +
        "or set PR_BODY — which is what the workflow does, from the pull request itself.",
    );
    process.exitCode = 1;
    return;
  }
  const body = fileAt >= 0 ? readFileSync(argv[fileAt + 1], "utf8") : process.env.PR_BODY;
  if (!body.trim()) {
    // A pull request whose body is empty carries no field, so it claims nothing.
    console.log("OK: the body is empty, so it claims nothing");
    return;
  }
  const bad = untagged(body);
  const open = unsettled(body);
  if (!bad.length && !open.length) {
    console.log("OK: every listed assumption names what its observation needs and how it was settled");
    return;
  }
  for (const item of bad) console.error(`untagged assumption: ${item.slice(0, 160)}`);
  if (bad.length)
    console.error(
      `\n${bad.length} assumption(s) name none of ${TAGS.join(" / ")}.\n` +
        "An observation needing none of those is one to take before opening the pull request:\n" +
        "take it and drop the line, or tag the dependency that stops you.",
    );
  for (const item of open) console.error(`unsettled assumption: ${item.slice(0, 160)}`);
  if (open.length)
    console.error(
      `\n${open.length} tagged assumption(s) carry no "Result" or "Left open" entry.\n` +
        "Settle each before opening the pull request and write the fact or the spec it came to under it,\n" +
        "or, only where you were explicitly told to open it with the item still open, write what stays open\n" +
        "under a Left open entry.",
    );
  process.exitCode = 1;
}

/** Whether this file is the program. Node stamps `import.meta.url` with the resolved path
 *  and leaves `process.argv[1]` as it was typed, so a run reached through a symlink
 *  compares unequal as strings and would exit 0 having read nothing. */
function isEntry() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntry()) main();

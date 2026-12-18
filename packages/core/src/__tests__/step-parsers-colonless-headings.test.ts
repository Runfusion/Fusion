import { describe, expect, it } from "vitest";

import { matchStepHeadings, parseStepHeadings } from "../tasks/step-parsers.js";

/*
 * Regression for a plan whose step headings carry no colon after the number
 * (`### Step 1 - Title`). The legacy regex `[^:]*:\s*` matched across line
 * breaks, so each such heading captured the text after the next colon anywhere
 * in the plan (a code fence, a table row, a path fragment) as its step name.
 */
describe("step parser keeps a heading match on one line", () => {
  it("yields no steps for a plan whose step headings have no colon", () => {
    const plan = [
      "# Fix doubled quotation marks in the no-results panel",
      "",
      "## Implementation steps",
      "",
      "### Step 1 — Re-confirm the pre-state and capture the red",
      "",
      "| 2. `grep -n \"empty-query\" site/index.html` — expect `site/index.html:174` and",
      "   `site/assets/app.js:88` to carry the wrapper.",
      "",
      "### Step 2 — Fix the markup side",
      "",
      "Edit it like this:",
      "```js",
      "const term = readQuery();",
      "```",
      "",
      "### Step 3 — Record it",
      "",
      "**5.0 Stash protocol.** `tools/verify.py:127 changed_pages()` runs",
      "",
      "## Acceptance criteria",
    ].join("\n");

    expect(matchStepHeadings(plan)).toEqual([]);
    expect(parseStepHeadings(plan)).toEqual([]);
  });

  it.each(["###\nStep 1: First", "### Step\n1: First", "### Step 1\n: First"])(
    "does not assemble a heading across a line break: %j",
    (broken) => {
      expect(matchStepHeadings(broken)).toEqual([]);
      expect(parseStepHeadings(broken)).toEqual([]);
    },
  );

  it("accepts spaces or tabs between the heading parts", () => {
    expect(parseStepHeadings("###\tStep  1:  First")[0]?.name).toBe("First");
  });

  it("still parses colon headings, including a title that contains a colon", () => {
    const steps = parseStepHeadings([
      "### Step 0: Preflight (read-only)",
      "### Step 1: Fix the markup: keep the wrapper",
      "### Step 2: Regenerate the search index",
    ].join("\n"));

    expect(steps.map((step) => step.name)).toEqual([
      "Preflight (read-only)",
      "Fix the markup: keep the wrapper",
      "Regenerate the search index",
    ]);
  });

  it("never lets a step name run past the heading line", () => {
    const steps = parseStepHeadings("### Step 1: First\nthe next line: has a colon\n### Step 2: Second");

    expect(steps.map((step) => step.name)).toEqual(["First", "Second"]);
  });

  it("tolerates carriage returns at the end of a heading line", () => {
    const steps = parseStepHeadings("### Step 1: First\r\n### Step 2: Second\r\n");

    expect(steps.map((step) => step.name)).toEqual(["First", "Second"]);
  });

  it("keeps documented dependency annotations working", () => {
    // Annotated dependencies are 1-based: `(depends: 1)` refers to the first step.
    const steps = parseStepHeadings([
      "### Step 0: Preflight",
      "### Step 1: Evidence captures",
      "### Step 2 (depends: 1): Page updates",
    ].join("\n"));

    expect(steps[2]).toMatchObject({ name: "Page updates", dependsOn: [0] });
  });
});

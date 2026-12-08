import { describe, expect, it } from "vitest";
import { repeatSummary, type TestRow } from "./tests";

const row = (id: string, round: number, passed: boolean): TestRow => ({
  id,
  line: null,
  round,
  question: `Question ${id}`,
  expectation: "answer",
  expectedUrl: null,
  passed,
  failure: passed ? null : "The agent found no answer",
  outcome: passed ? "answered" : "no_answer",
  reason: null,
  searchQueries: [],
  sourcesFound: 1,
  foundPages: [],
  citedPages: [],
  expectedPageFound: null,
  expectedPageCited: null,
  evidenceFound: null,
  answer: null,
  totalMs: 1000,
  inputTokens: 1,
  outputTokens: 1,
});

describe("repeatSummary", () => {
  it("counts a round cut short by its own results, and in-every-round only for tests every round ran", () => {
    const summary = repeatSummary([
      [row("a", 1, true), row("b", 1, false), row("c", 1, true)],
      [row("a", 2, true), row("c", 2, false)],
    ]);
    expect(summary).toContain("UNSTABLE c (answer, passed 1 of 2): Question c\n");
    expect(summary).not.toContain("FAILED b");
    expect(summary).toContain("2 rounds of 3 tests: 2 of 3, 1 of 2 passed (mean 1.5, 60 %)\n");
    expect(summary).toContain("In every round: 1 passed, 0 failed; 1 unstable; 1 not run in every round\n");
  });
});

import { describe, expect, it } from "vitest";
import type { TestRunItem } from "@support-agent/shared/api/agents";
import { changesBetween } from "./test-runs";

const item = (testId: string, passed: boolean): TestRunItem => ({
  testId,
  question: testId,
  expectation: "answer",
  expectedUrl: null,
  mustSay: [],
  evidence: null,
  headline: null,
  mentioned: false,
  passed,
  failure: passed ? null : "The agent found no answer",
  outcome: passed ? "answered" : "no_answer",
  expectedPageFound: null,
  expectedPageCited: null,
  evidenceFound: null,
});

describe("changesBetween", () => {
  it("lists the tests of both runs whose verdict changed, newly failing first", () => {
    const previous = [item("a", true), item("b", false), item("c", true), item("gone", false)];
    const current = [item("b", true), item("a", false), item("c", true), item("new", false)];
    expect(changesBetween(previous, current).map((change) => [change.testId, change.passed])).toEqual([
      ["a", false],
      ["b", true],
    ]);
  });

  it("leaves out a test edited between the runs", () => {
    const edited = { ...item("a", false), question: "Where is the printer on floor 3?" };
    expect(changesBetween([item("a", true)], [edited])).toEqual([]);
    expect(changesBetween([item("a", true)], [{ ...item("a", false), mentioned: true }])).toEqual([]);
  });
});

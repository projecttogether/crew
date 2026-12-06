import { describe, expect, it } from "vitest";
import type { TestRunItem } from "@support-agent/shared/api/agents";
import { changesBetween } from "./test-runs";

const item = (testId: string, passed: boolean): TestRunItem => ({
  testId,
  question: testId,
  expectation: "answer",
  expectedUrl: null,
  passed,
  failure: passed ? null : "The agent found no answer",
  outcome: passed ? "answered" : "no_answer",
  expectedPageFound: null,
  expectedPageCited: null,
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
});

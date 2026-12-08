import { describe, expect, it } from "vitest";
import type { TestRun, TestRunItem } from "@support-agent/shared/api/agents";
import { isDue, nextMonth, scheduledRunText } from "./scheduled-tests";

describe("isDue", () => {
  const now = new Date("2026-12-06T10:00:00Z");

  it("runs a schedule's first run at once and never runs when off", () => {
    expect(isDue("weekly", null, now)).toBe(true);
    expect(isDue("monthly", null, now)).toBe(true);
    expect(isDue("off", null, now)).toBe(false);
  });

  it("waits a week or a calendar month, less the hour between checks", () => {
    expect(isDue("weekly", new Date("2026-11-29T10:30:00Z"), now)).toBe(true);
    expect(isDue("weekly", new Date("2026-11-29T11:30:00Z"), now)).toBe(false);
    expect(isDue("monthly", new Date("2026-11-06T10:30:00Z"), now)).toBe(true);
    expect(isDue("monthly", new Date("2026-11-07T09:00:00Z"), now)).toBe(false);
  });
});

describe("nextMonth", () => {
  it("keeps the day, or takes the month's last day when it is shorter", () => {
    const next = (iso: string) => nextMonth(new Date(iso)).toISOString();
    expect(next("2026-12-06T10:00:00.000Z")).toBe("2027-01-06T10:00:00.000Z");
    expect(next("2027-01-31T10:00:00.000Z")).toBe("2027-02-28T10:00:00.000Z");
    expect(next("2028-01-31T10:00:00.000Z")).toBe("2028-02-29T10:00:00.000Z");
    expect(next("2027-02-28T10:00:00.000Z")).toBe("2027-03-28T10:00:00.000Z");
    expect(isDue("monthly", new Date("2027-01-31T10:00:00Z"), new Date("2027-02-28T09:30:00Z"))).toBe(true);
  });
});

describe("scheduledRunText", () => {
  const agent = { id: "a1", name: "IT <support>" };
  const run = (fields: Partial<TestRun>): TestRun => ({
    id: "r1",
    agentId: "a1",
    trigger: "schedule",
    status: "done",
    error: null,
    model: "Anthropic small",
    total: 10,
    done: 10,
    passed: 8,
    expectedTotal: 0,
    expectedSearched: 0,
    expectedFound: 0,
    expectedCited: 0,
    evidenceTotal: 0,
    evidenceSearched: 0,
    evidenceFound: 0,
    inputTokens: 0,
    outputTokens: 0,
    startedAt: "2026-12-06T10:00:00.000Z",
    finishedAt: "2026-12-06T10:05:00.000Z",
    previousPassed: null,
    ...fields,
  });
  const item = (passed: boolean) => ({ passed }) as TestRunItem;

  it("reports the result, the change since the previous run and links the runs", () => {
    const previous = run({ passed: 9, startedAt: "2026-11-06T10:00:00.000Z" });
    expect(
      scheduledRunText(agent, "monthly", run({}), previous, [item(false), item(false), item(true)]),
    ).toBe(
      ":test_tube: *IT &lt;support&gt;* passed 8 of 10 saved tests (80 %) in the monthly run, 1 fewer than on 2026-11-06 (9 of 10). Newly failing: 2, newly passing: 1. <http://localhost:3000/agents/a1?tab=test|Test runs>",
    );
    expect(scheduledRunText(agent, "weekly", run({}), null, [])).toBe(
      ":test_tube: *IT &lt;support&gt;* passed 8 of 10 saved tests (80 %) in the weekly run. <http://localhost:3000/agents/a1?tab=test|Test runs>",
    );
  });

  it("says why a run did not finish", () => {
    expect(
      scheduledRunText(agent, "weekly", run({ status: "failed", error: "Choose a model" }), null, []),
    ).toContain("The weekly test run of *IT &lt;support&gt;* did not finish: Choose a model.");
  });
});

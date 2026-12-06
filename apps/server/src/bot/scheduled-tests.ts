import { and, count, desc, eq, inArray, ne } from "drizzle-orm";
import type { TestRun, TestRunItem, TestSchedule } from "@support-agent/shared/api/agents";
import { config } from "../config";
import type { Db } from "../db/client";
import { agents, agentTests, testRuns } from "../db/schema";
import { escapeMrkdwn } from "../agent/slack-format";
import { AppError } from "../http/errors";
import { logger } from "../logger";
import { loadTestRun, markInterrupted, recordFailedRun, startTestRun } from "../modules/test-runs";

const DAY_MS = 24 * 60 * 60_000;
/** Runs start at the hourly check after they are due; the slack keeps them from drifting later. */
const SLACK_MS = 60 * 60_000;

/** Whether a run is due, given when the last one started. */
export function isDue(schedule: TestSchedule, lastStartedAt: Date | null, now: Date): boolean {
  if (schedule === "off") return false;
  if (!lastStartedAt) return true;
  const next = new Date(lastStartedAt);
  if (schedule === "weekly") next.setTime(next.getTime() + 7 * DAY_MS);
  else next.setUTCMonth(next.getUTCMonth() + 1);
  return now.getTime() >= next.getTime() - SLACK_MS;
}

const percent = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 100));

/** The Slack message after a scheduled run, for the alert channel. */
export function scheduledRunText(
  agent: { id: string; name: string },
  schedule: TestSchedule,
  run: TestRun,
  previous: TestRun | null,
  changes: TestRunItem[],
): string {
  const name = `*${escapeMrkdwn(agent.name)}*`;
  const link = `<${config().APP_URL}/agents/${agent.id}?tab=test|Test runs>`;
  const every = schedule === "weekly" ? "weekly" : "monthly";
  if (run.status !== "done") {
    return `:warning: The ${every} test run of ${name} did not finish: ${escapeMrkdwn(run.error ?? "interrupted")}. ${link}`;
  }
  let text = `:test_tube: ${name} passed ${run.passed} of ${run.total} saved tests (${percent(run.passed, run.total)} %) in the ${every} run`;
  if (previous) {
    const date = previous.startedAt.slice(0, 10);
    const difference = run.passed - previous.passed;
    text +=
      difference === 0
        ? `, as many as on ${date}`
        : `, ${Math.abs(difference)} ${difference > 0 ? "more" : "fewer"} than on ${date} (${previous.passed} of ${previous.total})`;
    const failing = changes.filter((item) => !item.passed).length;
    const passing = changes.length - failing;
    if (changes.length > 0) text += `. Newly failing: ${failing}, newly passing: ${passing}`;
  }
  return `${text}. ${link}`;
}

/**
 * Runs the saved tests of every agent whose schedule is due, one agent after
 * the other, and reports each run with `notify` (the alert channel). A run
 * that could not start (no model, for example) is stored as failed, so it is
 * tried again only at the next due time. Interrupted runs don't count: the
 * next check runs them again.
 */
export async function runDueTests(db: Db, notify: (text: string) => Promise<void>, now = new Date()) {
  await markInterrupted(db);
  const scheduled = await db
    .select({ id: agents.id, name: agents.name, testSchedule: agents.testSchedule })
    .from(agents)
    .where(ne(agents.testSchedule, "off"));
  for (const agent of scheduled) {
    const schedule = agent.testSchedule as TestSchedule;
    const [last] = await db
      .select({ startedAt: testRuns.startedAt })
      .from(testRuns)
      .where(and(eq(testRuns.agentId, agent.id), inArray(testRuns.status, ["running", "done", "failed"])))
      .orderBy(desc(testRuns.startedAt))
      .limit(1);
    if (!isDue(schedule, last?.startedAt ?? null, now)) continue;
    const [saved] = await db
      .select({ value: count() })
      .from(agentTests)
      .where(eq(agentTests.agentId, agent.id));
    if (!saved?.value) continue;

    let run: TestRun;
    try {
      run = await (await startTestRun(db, agent.id, "schedule")).finished;
    } catch (error) {
      if (error instanceof AppError && error.code === "tests_running") continue;
      logger.warn({ err: error, agentId: agent.id }, "scheduled test run could not start");
      run = await recordFailedRun(db, agent.id, "schedule", saved.value, error);
    }
    const detail = await loadTestRun(db, agent.id, run.id);
    await notify(scheduledRunText(agent, schedule, run, detail.previous, detail.changes)).catch(
      (error: unknown) => logger.warn({ err: error, agentId: agent.id }, "test run message failed"),
    );
  }
}

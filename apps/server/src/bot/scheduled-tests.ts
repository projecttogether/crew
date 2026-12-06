import { and, count, desc, eq, inArray, ne } from "drizzle-orm";
import type { TestRun, TestRunItem, TestSchedule } from "@support-agent/shared/api/agents";
import { config } from "../config";
import type { Db, DbOrTx, Tx } from "../db/client";
import { agents, agentTests, testRuns } from "../db/schema";
import { escapeMrkdwn } from "../agent/slack-format";
import { AppError } from "../http/errors";
import { logger } from "../logger";
import { testRuntime } from "../modules/agents";
import { loadTestRun, markInterrupted, recordFailedRun, startTestRun } from "../modules/test-runs";

const DAY_MS = 24 * 60 * 60_000;
/** Runs start at the hourly check after they are due; the slack keeps them from drifting later. */
const SLACK_MS = 60 * 60_000;

/** Whether a run is due, given when the last one started. */
export function isDue(schedule: TestSchedule, lastStartedAt: Date | null, now: Date): boolean {
  if (schedule === "off") return false;
  if (!lastStartedAt) return true;
  const next =
    schedule === "weekly" ? new Date(lastStartedAt.getTime() + 7 * DAY_MS) : nextMonth(lastStartedAt);
  return now.getTime() >= next.getTime() - SLACK_MS;
}

/** The same day and time a month later; the month's last day when it is shorter (31 Jan → 28 Feb). */
export function nextMonth(date: Date): Date {
  const next = new Date(date);
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return next;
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
 * tried again only at the next due time; other errors are tried again at the
 * next check. Interrupted runs don't count: the next check runs them again.
 */
export async function runDueTests(db: Db, notify: (text: string) => Promise<void>, now = new Date()) {
  await markInterrupted(db);
  const scheduled = await db
    .select({ id: agents.id, name: agents.name, testSchedule: agents.testSchedule })
    .from(agents)
    .where(ne(agents.testSchedule, "off"));
  for (const agent of scheduled) {
    try {
      await runIfDue(db, agent, notify, now);
    } catch (error) {
      // A database hiccup, for example: the next check tries again.
      logger.warn({ err: error, agentId: agent.id }, "scheduled test run failed");
    }
  }
}

/** When the agent's last run (not an interrupted one) started. */
async function lastStart(db: DbOrTx, agentId: string): Promise<Date | null> {
  const [last] = await db
    .select({ startedAt: testRuns.startedAt })
    .from(testRuns)
    .where(and(eq(testRuns.agentId, agentId), inArray(testRuns.status, ["running", "done", "failed"])))
    .orderBy(desc(testRuns.startedAt))
    .limit(1);
  return last?.startedAt ?? null;
}

async function runIfDue(
  db: Db,
  agent: { id: string; name: string; testSchedule: string },
  notify: (text: string) => Promise<void>,
  now: Date,
) {
  const schedule = agent.testSchedule as TestSchedule;
  if (!isDue(schedule, await lastStart(db, agent.id), now)) return;
  const [saved] = await db
    .select({ value: count() })
    .from(agentTests)
    .where(eq(agentTests.agentId, agent.id));
  if (!saved?.value) return;
  // Checked again under the agent's row lock, as the run is recorded: another
  // bot process may have run it meanwhile, or an editor turned the schedule off.
  const claim = async (tx: Tx) => {
    const [current] = await tx
      .select({ testSchedule: agents.testSchedule })
      .from(agents)
      .where(eq(agents.id, agent.id));
    return isDue((current?.testSchedule ?? "off") as TestSchedule, await lastStart(tx, agent.id), now);
  };

  let run: TestRun;
  try {
    run = await (await startTestRun(db, agent.id, "schedule", { claim })).finished;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (error.code === "tests_running" || error.code === "not_due") return;
    // What the agent lacks (no model, for example) is stored as a failed run,
    // so the schedule waits for the next due time instead of trying every hour;
    // unless it was fixed meanwhile, which the next check then runs.
    logger.warn({ err: error, agentId: agent.id }, "scheduled test run could not start");
    const stillFails = async (tx: Tx) =>
      testRuntime(tx, agent.id).then(
        () => false,
        () => true,
      );
    const failed = await recordFailedRun(
      db,
      agent.id,
      "schedule",
      saved.value,
      error,
      async (tx) => (await claim(tx)) && (await stillFails(tx)),
    );
    if (!failed) return;
    run = failed;
  }
  const detail = await loadTestRun(db, agent.id, run.id);
  await notify(scheduledRunText(agent, schedule, run, detail.previous, detail.changes)).catch(
    (error: unknown) => logger.warn({ err: error, agentId: agent.id }, "test run message failed"),
  );
}

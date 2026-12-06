import { Hono } from "hono";
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import {
  testScheduleInputSchema,
  type AgentTest,
  type TestRun,
  type TestRunDetail,
  type TestRunItem,
  type TestRunList,
  type TestRunTrigger,
  type TestSchedule,
} from "@support-agent/shared/api/agents";
import { getDb, type Db, type DbOrTx } from "../db/client";
import { agents, agentTests, testRuns } from "../db/schema";
import { audit } from "../core/audit";
import type { Actor } from "../auth/principal";
import type { AppEnv } from "../http/env";
import { AppError, conflict, notFound } from "../http/errors";
import { idParam, jsonBody, requireUser } from "../http/middleware";
import { logger } from "../logger";
import { inParallel, runTest, testRuntime, type CaseRun } from "./agents";
import { iso, isoRequired } from "./util";

/** A running run whose counts did not change for this long was interrupted. */
const STALE_MS = 15 * 60_000;
/** Tests that run at the same time. */
const PARALLEL = 4;

type RunRow = typeof testRuns.$inferSelect;

function toRun(row: RunRow): TestRun {
  return {
    id: row.id,
    agentId: row.agentId,
    trigger: row.trigger as TestRun["trigger"],
    status: row.status as TestRun["status"],
    error: row.error,
    model: row.model,
    total: row.total,
    done: row.done,
    passed: row.passed,
    expectedTotal: row.expectedTotal,
    expectedSearched: row.expectedSearched,
    expectedFound: row.expectedFound,
    expectedCited: row.expectedCited,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    startedAt: isoRequired(row.startedAt),
    finishedAt: iso(row.finishedAt),
  };
}

/** Runs left `running` by a process that stopped become `interrupted`. */
export async function markInterrupted(db: DbOrTx, agentId?: string) {
  await db
    .update(testRuns)
    .set({ status: "interrupted", finishedAt: sql`${testRuns.updatedAt}` })
    .where(
      and(
        eq(testRuns.status, "running"),
        lt(testRuns.updatedAt, new Date(Date.now() - STALE_MS)),
        agentId ? eq(testRuns.agentId, agentId) : undefined,
      ),
    );
}

function itemOf(row: typeof agentTests.$inferSelect, run: CaseRun): TestRunItem {
  return {
    testId: row.id,
    question: row.question,
    expectation: row.expectation as TestRunItem["expectation"],
    expectedUrl: row.expectedUrl,
    passed: run.passed,
    failure: run.failure,
    outcome: run.result.outcome,
    expectedPageFound: run.expectedPageFound,
    expectedPageCited: run.expectedPageCited,
  };
}

/** The counts of the expected pages, as `cli tests run` prints them. */
function expectedCounts(items: TestRunItem[]) {
  const withUrl = items.filter((item) => item.expectedPageCited !== null);
  const searched = withUrl.filter((item) => item.expectedPageFound !== null);
  return {
    expectedTotal: withUrl.length,
    expectedSearched: searched.length,
    expectedFound: searched.filter((item) => item.expectedPageFound).length,
    expectedCited: withUrl.filter((item) => item.expectedPageCited).length,
  };
}

/** A short message for a failed run, without internal details. */
function failureOf(error: unknown): string {
  if (error instanceof AppError) return error.message;
  return "The run stopped with an error; the logs have the details";
}

export type RunProgress = {
  /** Called after each test with its position among the saved tests. */
  onRun?: (index: number, test: AgentTest, run: CaseRun) => void;
};

/**
 * Starts a run of all saved tests of an agent, four at a time: refused
 * (AppError) when the agent has no model or no saved tests, or a run of the
 * agent is still going. `finished` settles with the stored run; it does not
 * reject for a failed test or model error, which the run records.
 */
export async function startTestRun(
  db: Db,
  agentId: string,
  trigger: TestRunTrigger,
  progress: RunProgress = {},
): Promise<{ run: TestRun; finished: Promise<TestRun> }> {
  const runtime = await testRuntime(db, agentId);
  const rows = await db
    .select()
    .from(agentTests)
    .where(eq(agentTests.agentId, agentId))
    .orderBy(asc(agentTests.createdAt));
  if (rows.length === 0) throw new AppError(404, "no_tests", "The agent has no saved tests");
  await markInterrupted(db, agentId);
  const target = runtime.main ?? runtime.fallback;
  const [created] = await db
    .insert(testRuns)
    .values({
      agentId,
      trigger,
      total: rows.length,
      model: target ? `${target.connection.name} ${target.model}` : null,
    })
    .onConflictDoNothing()
    .returning();
  if (!created) throw conflict("The agent's tests are running already", "tests_running");

  const finished = (async () => {
    const items: TestRunItem[] = new Array(rows.length);
    try {
      await inParallel(
        rows.map((row, index) => ({ row, index })),
        PARALLEL,
        async ({ row, index }) => {
          const { test, run } = await runTest(db, runtime, row);
          items[index] = itemOf(row, run);
          // Increments: the four tests finish in any order.
          await db
            .update(testRuns)
            .set({
              done: sql`${testRuns.done} + 1`,
              passed: sql`${testRuns.passed} + ${run.passed ? 1 : 0}`,
              inputTokens: sql`${testRuns.inputTokens} + ${run.result.usage.inputTokens}`,
              outputTokens: sql`${testRuns.outputTokens} + ${run.result.usage.outputTokens}`,
              updatedAt: new Date(),
            })
            .where(eq(testRuns.id, created.id));
          progress.onRun?.(index, test, run);
        },
      );
      const [row] = await db
        .update(testRuns)
        .set({
          status: "done",
          results: items,
          ...expectedCounts(items),
          updatedAt: new Date(),
          finishedAt: new Date(),
        })
        .where(eq(testRuns.id, created.id))
        .returning();
      return toRun(row!);
    } catch (error) {
      logger.warn({ err: error, agentId, testRunId: created.id }, "test run failed");
      const done = items.filter(Boolean);
      const [row] = await db
        .update(testRuns)
        .set({
          status: "failed",
          error: failureOf(error),
          results: done,
          ...expectedCounts(done),
          updatedAt: new Date(),
          finishedAt: new Date(),
        })
        .where(eq(testRuns.id, created.id))
        .returning();
      return toRun(row!);
    }
  })();
  return { run: toRun(created), finished };
}

/** Tests in both runs whose verdict changed: newly failing first. */
export function changesBetween(previous: TestRunItem[], current: TestRunItem[]): TestRunItem[] {
  const before = new Map(previous.map((item) => [item.testId, item.passed]));
  const changed = current.filter(
    (item) => before.has(item.testId) && before.get(item.testId) !== item.passed,
  );
  return [...changed.filter((item) => !item.passed), ...changed.filter((item) => item.passed)];
}

/** The last finished run before `run`, with its verdicts. */
async function previousRun(db: DbOrTx, run: RunRow): Promise<RunRow | null> {
  const [row] = await db
    .select()
    .from(testRuns)
    .where(
      and(
        eq(testRuns.agentId, run.agentId),
        eq(testRuns.status, "done"),
        lt(testRuns.startedAt, run.startedAt),
      ),
    )
    .orderBy(desc(testRuns.startedAt))
    .limit(1);
  return row ?? null;
}

export async function listTestRuns(db: DbOrTx, agentId: string): Promise<TestRunList> {
  const [agent] = await db
    .select({ testSchedule: agents.testSchedule })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!agent) throw notFound("Agent not found");
  await markInterrupted(db, agentId);
  const rows = await db
    .select()
    .from(testRuns)
    .where(eq(testRuns.agentId, agentId))
    .orderBy(desc(testRuns.startedAt))
    .limit(50);
  return { schedule: agent.testSchedule as TestSchedule, items: rows.map(toRun) };
}

export async function loadTestRun(db: DbOrTx, agentId: string, runId: string): Promise<TestRunDetail> {
  await markInterrupted(db, agentId);
  const [row] = await db
    .select()
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.agentId, agentId)));
  if (!row) throw notFound("Test run not found");
  const previous = await previousRun(db, row);
  return {
    ...toRun(row),
    results: row.results,
    previous: previous ? toRun(previous) : null,
    changes: previous ? changesBetween(previous.results, row.results) : [],
  };
}

export async function setTestSchedule(
  actor: Actor,
  agentId: string,
  schedule: TestSchedule,
): Promise<TestSchedule> {
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(agents)
      .set({ testSchedule: schedule })
      .where(eq(agents.id, agentId))
      .returning({ name: agents.name });
    if (!row) throw notFound("Agent not found");
    await audit(tx, actor, {
      action: "agent.test_schedule",
      entityType: "agent",
      entityId: agentId,
      summary: `Set the automatic test runs of agent "${row.name}" to ${schedule}`,
    });
  });
  return schedule;
}

/** Stores a run that could not start, so the schedule waits for the next due time. */
export async function recordFailedRun(
  db: DbOrTx,
  agentId: string,
  trigger: TestRunTrigger,
  total: number,
  error: unknown,
): Promise<TestRun> {
  const [row] = await db
    .insert(testRuns)
    .values({ agentId, trigger, status: "failed", error: failureOf(error), total, finishedAt: new Date() })
    .returning();
  return toRun(row!);
}

// ---------------------------------------------------------------------------
// Routes (editors and admins)
// ---------------------------------------------------------------------------

/** Runs started here that are still going; tests wait for them. */
const pending = new Set<Promise<unknown>>();

/** Settles when every run this process started from the page is finished (for tests). */
export async function settledTestRuns() {
  await Promise.all([...pending]);
}

const router = new Hono<AppEnv>();

router.get("/agents/:id/test-runs", async (c) => {
  requireUser(c);
  return c.json(await listTestRuns(getDb(), idParam(c)));
});

/** Starts "Run all" in the background; the page follows the run's counts. */
router.post("/agents/:id/test-runs", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const { run, finished } = await startTestRun(getDb(), id, "manual");
  const settled = finished
    .catch((error: unknown) => logger.error({ err: error, agentId: id }, "test run not stored"))
    .finally(() => pending.delete(settled));
  pending.add(settled);
  return c.json(run, 202);
});

router.get("/agents/:id/test-runs/:runId", async (c) => {
  requireUser(c);
  return c.json(await loadTestRun(getDb(), idParam(c), idParam(c, "runId")));
});

router.put("/agents/:id/test-schedule", async (c) => {
  const actor = requireUser(c);
  const input = await jsonBody(c, testScheduleInputSchema);
  return c.json({ schedule: await setTestSchedule(actor, idParam(c), input.schedule) });
});

export default router;

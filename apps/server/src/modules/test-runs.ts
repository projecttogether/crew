import { Hono } from "hono";
import { and, asc, desc, eq, getTableColumns, lt, sql } from "drizzle-orm";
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
import { getDb, type Db, type DbOrTx, type Tx } from "../db/client";
import { agents, agentTests, testRuns, type StoredTestRunItem } from "../db/schema";
import { audit } from "../core/audit";
import { notifyConfigChanged } from "../core/config-events";
import type { Actor } from "../auth/principal";
import type { AppEnv } from "../http/env";
import { AppError, conflict, notFound } from "../http/errors";
import { idParam, jsonBody, requireUser } from "../http/middleware";
import { logger } from "../logger";
import { caseOf, runCase, saveTestResult, testRuntime, type CaseRun } from "./agents";
import { iso, isoRequired } from "./util";

/** A running run whose counts did not change for this long was interrupted. */
const STALE_MS = 15 * 60_000;
/** Tests that run at the same time. */
const PARALLEL = 4;

type RunRow = typeof testRuns.$inferSelect;

function toRun(row: Omit<RunRow, "results">, previousPassed: number | null = null): TestRun {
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
    evidenceTotal: row.evidenceTotal,
    evidenceSearched: row.evidenceSearched,
    evidenceFound: row.evidenceFound,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    startedAt: isoRequired(row.startedAt),
    finishedAt: iso(row.finishedAt),
    previousPassed,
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
    mustSay: row.mustSay,
    evidence: row.evidence,
    headline: row.headline,
    mentioned: row.mentioned,
    passed: run.passed,
    failure: run.failure,
    outcome: run.result.outcome,
    expectedPageFound: run.expectedPageFound,
    expectedPageCited: run.expectedPageCited,
    evidenceFound: run.evidenceFound,
  };
}

/** A stored verdict as the API shows it: runs from before phrases and evidence get none. */
function itemFromStored(item: StoredTestRunItem): TestRunItem {
  return {
    ...item,
    mustSay: item.mustSay ?? [],
    evidence: item.evidence ?? null,
    evidenceFound: item.evidenceFound ?? null,
  };
}

/** The counts of the expected pages and the evidence, as `cli tests run` prints them. */
function expectedCounts(items: TestRunItem[]) {
  const withUrl = items.filter((item) => item.expectedPageCited !== null);
  const searched = withUrl.filter((item) => item.expectedPageFound !== null);
  const withEvidence = items.filter((item) => item.evidence !== null);
  const evidenceSearched = withEvidence.filter((item) => item.evidenceFound !== null);
  return {
    expectedTotal: withUrl.length,
    expectedSearched: searched.length,
    expectedFound: searched.filter((item) => item.expectedPageFound).length,
    expectedCited: withUrl.filter((item) => item.expectedPageCited).length,
    evidenceTotal: withEvidence.length,
    evidenceSearched: evidenceSearched.length,
    evidenceFound: evidenceSearched.filter((item) => item.evidenceFound).length,
  };
}

/** A short message for a failed run, without internal details. */
function failureOf(error: unknown): string {
  if (error instanceof AppError) return error.message;
  return "The run stopped with an error; the logs have the details";
}

export type RunOptions = {
  /** Called after each test with its position among the saved tests. */
  onRun?: (index: number, test: AgentTest, run: CaseRun) => void;
  /**
   * Checked under the agent's row lock right before the run is recorded (the
   * schedule's check that the run is still due); false refuses with `not_due`.
   */
  claim?: (tx: Tx) => Promise<boolean>;
};

/** Locks the agent's row for the rest of the transaction; refuses an unknown agent. */
async function lockAgent(tx: Tx, agentId: string) {
  const [row] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
  if (!row) throw notFound("Agent not found");
}

/**
 * Starts a run of all saved tests of an agent, four at a time: refused
 * (AppError) when the agent has no model or no saved tests, or a run of the
 * agent is still going. `finished` settles with the stored run; it does not
 * reject for a failed test or model error, which the run records. After an
 * unexpected error no further test starts, and the run is stored as failed
 * once the tests in progress are done. A run marked interrupted meanwhile (its
 * counts stopped for 15 minutes) writes nothing more.
 */
export async function startTestRun(
  db: Db,
  agentId: string,
  trigger: TestRunTrigger,
  options: RunOptions = {},
): Promise<{ run: TestRun; finished: Promise<TestRun> }> {
  const runtime = await testRuntime(db, agentId);
  const rows = await db
    .select()
    .from(agentTests)
    .where(eq(agentTests.agentId, agentId))
    .orderBy(asc(agentTests.createdAt));
  if (rows.length === 0) throw new AppError(404, "no_tests", "The agent has no saved tests");
  const target = runtime.main ?? runtime.fallback;
  const created = await db.transaction(async (tx) => {
    await lockAgent(tx, agentId);
    if (options.claim && !(await options.claim(tx))) {
      throw conflict("The run is not due any more", "not_due");
    }
    await markInterrupted(tx, agentId);
    const [row] = await tx
      .insert(testRuns)
      .values({
        agentId,
        trigger,
        total: rows.length,
        model: target ? `${target.connection.name} ${target.model}` : null,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw conflict("The agent's tests are running already", "tests_running");
    return row;
  });
  /** Only while the run is still the agent's running one. */
  const owned = and(eq(testRuns.id, created.id), eq(testRuns.status, "running"));

  const finished = (async () => {
    const items: (TestRunItem | undefined)[] = new Array(rows.length);
    let next = 0;
    // Set by the workers: the run was marked interrupted, or an unexpected error.
    const stop: { lost: boolean; failure: { error: unknown } | null } = { lost: false, failure: null };
    const worker = async () => {
      while (!stop.lost && !stop.failure && next < rows.length) {
        const index = next++;
        const row = rows[index]!;
        try {
          const run = await runCase(runtime, caseOf(row));
          // Counts and the test's last result together, while the run is still
          // running: the counts' row lock keeps it from being marked interrupted
          // in between. Increments: the four tests finish in any order.
          const test = await db.transaction(async (tx) => {
            // The agent first, as its deletion does (agent, saved tests, runs): no deadlock.
            const [agent] = await tx
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.id, agentId))
              .for("key share");
            if (!agent) return null;
            const [counted] = await tx
              .update(testRuns)
              .set({
                done: sql`${testRuns.done} + 1`,
                passed: sql`${testRuns.passed} + ${run.passed ? 1 : 0}`,
                inputTokens: sql`${testRuns.inputTokens} + ${run.result.usage.inputTokens}`,
                outputTokens: sql`${testRuns.outputTokens} + ${run.result.usage.outputTokens}`,
                updatedAt: new Date(),
              })
              .where(owned)
              .returning({ id: testRuns.id });
            return counted ? saveTestResult(tx, row, run) : null;
          });
          if (!test) {
            stop.lost = true;
            return;
          }
          items[index] = itemOf(row, run);
          options.onRun?.(index, test, run);
        } catch (error) {
          stop.failure ??= { error };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, rows.length) }, worker));
    const results = items.filter((item) => item !== undefined);
    const { failure } = stop;
    if (failure) logger.warn({ err: failure.error, agentId, testRunId: created.id }, "test run failed");
    const [row] = stop.lost
      ? []
      : await db
          .update(testRuns)
          .set({
            status: failure ? "failed" : "done",
            error: failure ? failureOf(failure.error) : null,
            results,
            ...expectedCounts(results),
            updatedAt: new Date(),
            finishedAt: new Date(),
          })
          .where(owned)
          .returning();
    if (row) return toRun(row);
    // Marked interrupted meanwhile: it stays so. Gone with its deleted agent: interrupted too.
    const [current] = await db.select().from(testRuns).where(eq(testRuns.id, created.id));
    return current ? toRun(current) : { ...toRun(created), status: "interrupted" as const };
  })();
  return { run: toRun(created), finished };
}

/**
 * What makes a test the same test across runs: an edited one is a new test.
 * The evidence does not change the verdict, so it does not count.
 */
const definition = (item: TestRunItem) =>
  JSON.stringify([
    item.question,
    item.expectation,
    item.expectedUrl,
    item.mustSay,
    item.headline,
    item.mentioned,
  ]);

/** Tests in both runs, unchanged, whose verdict changed: newly failing first. */
export function changesBetween(previous: TestRunItem[], current: TestRunItem[]): TestRunItem[] {
  const before = new Map(previous.map((item) => [item.testId, item]));
  const changed = current.filter((item) => {
    const earlier = before.get(item.testId);
    return (
      earlier !== undefined && definition(earlier) === definition(item) && earlier.passed !== item.passed
    );
  });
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
  // Without the verdicts: the page polls this while a run goes.
  const { results: _results, ...summary } = getTableColumns(testRuns);
  const rows = await db
    .select({
      ...summary,
      // The outer columns by name: Drizzle leaves out their table in a select.
      previousPassed: sql<number | null>`(
        select p.passed from test_runs p
        where p.agent_id = test_runs.agent_id and p.status = 'done' and p.started_at < test_runs.started_at
        order by p.started_at desc limit 1)`,
    })
    .from(testRuns)
    .where(eq(testRuns.agentId, agentId))
    .orderBy(desc(testRuns.startedAt))
    .limit(100);
  return {
    schedule: agent.testSchedule as TestSchedule,
    items: rows.map(({ previousPassed, ...row }) => toRun(row, previousPassed)),
  };
}

export async function loadTestRun(db: DbOrTx, agentId: string, runId: string): Promise<TestRunDetail> {
  await markInterrupted(db, agentId);
  const [row] = await db
    .select()
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.agentId, agentId)));
  if (!row) throw notFound("Test run not found");
  const previous = await previousRun(db, row);
  const results = row.results.map(itemFromStored);
  return {
    ...toRun(row, previous?.passed ?? null),
    results,
    previous: previous ? toRun(previous) : null,
    changes: previous ? changesBetween(previous.results.map(itemFromStored), results) : [],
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
    await notifyConfigChanged(tx);
  });
  return schedule;
}

/**
 * Stores a run that could not start, so the schedule waits for the next due
 * time; null when `claim` (under the agent's row lock) says it is not due.
 */
export async function recordFailedRun(
  db: Db,
  agentId: string,
  trigger: TestRunTrigger,
  total: number,
  error: unknown,
  claim: (tx: Tx) => Promise<boolean>,
): Promise<TestRun | null> {
  return db.transaction(async (tx) => {
    await lockAgent(tx, agentId);
    if (!(await claim(tx))) return null;
    const [row] = await tx
      .insert(testRuns)
      .values({ agentId, trigger, status: "failed", error: failureOf(error), total, finishedAt: new Date() })
      .returning();
    return toRun(row!);
  });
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

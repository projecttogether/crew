import { eq } from "drizzle-orm";
import {
  testCaseSchema,
  testScheduleSchema,
  type TestCase,
  type TestExpectation,
} from "@support-agent/shared/api/agents";
import { pageOf } from "../agent/reply";
import { operator } from "../auth/principal";
import { getDb } from "../db/client";
import { agentTests } from "../db/schema";
import { entityId } from "../http/json";
import { inParallel, loadAgent, runCase, testColumns, testRuntime, type CaseRun } from "../modules/agents";
import { listTestRuns, setTestSchedule, startTestRun } from "../modules/test-runs";
import { UsageError, type CliIo } from "./io";
import { parse } from "./settings";

const USAGE = `cli tests run --agent <id> [--stdin] [--json]
       cli tests import --agent <id>     (tests on stdin)
       cli tests history --agent <id> [--json]
       cli tests schedule --agent <id> [--set off|weekly|monthly]`;

/** What `--json` prints for one test. */
type TestRow = {
  /** The saved test's ID, or the line on stdin. */
  id: string | null;
  line: number | null;
  question: string;
  expectation: TestExpectation;
  expectedUrl: string | null;
  passed: boolean;
  failure: string | null;
  outcome: CaseRun["result"]["outcome"];
  reason: string | null;
  searchQueries: string[];
  /** Passages the search found; null when no search ran. */
  sourcesFound: number | null;
  /** The pages of the passages the model got, and those the answer cites or links, each once. */
  foundPages: string[];
  citedPages: string[];
  expectedPageFound: boolean | null;
  expectedPageCited: boolean | null;
  /** What the agent would post, or null. */
  answer: string | null;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
};

const unique = (values: (string | null)[]) => [...new Set(values.filter((value) => value !== null))];

function rowOf(
  test: { id: string | null; line: number | null; question: string; expectation: TestExpectation },
  expectedUrl: string | null,
  run: CaseRun,
): TestRow {
  const { result } = run;
  return {
    ...test,
    expectedUrl,
    passed: run.passed,
    failure: run.failure,
    outcome: result.outcome,
    reason: result.reason,
    searchQueries: result.searchQueries,
    sourcesFound: result.sourcesFound,
    foundPages: unique(result.sources.map((source) => source.url && pageOf(source.url))),
    citedPages: run.shownPages,
    expectedPageFound: run.expectedPageFound,
    expectedPageCited: run.expectedPageCited,
    answer: run.slackText,
    totalMs: result.timings.totalMs,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
  };
}

/** Tests from stdin, one JSON object per line; blank lines are skipped. */
function casesOf(text: string): { line: number; test: TestCase }[] {
  const cases: { line: number; test: TestCase }[] = [];
  text.split("\n").forEach((raw, index) => {
    if (raw.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new UsageError(`Line ${index + 1} is not JSON.`, USAGE);
    }
    const parsed = testCaseSchema.safeParse(value);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(the line)"))];
      throw new UsageError(`Line ${index + 1} is not a test: check ${fields.join(", ")}.`, USAGE);
    }
    cases.push({ line: index + 1, test: parsed.data });
  });
  if (cases.length === 0) throw new UsageError("No tests on stdin.", USAGE);
  return cases;
}

const percent = (part: number, whole: number) =>
  whole === 0 ? "-" : `${Math.round((part / whole) * 100)} %`;

/** The summary for the terminal: failures, then the counts. */
function summary(rows: TestRow[]): string {
  const lines: string[] = [];
  for (const row of rows.filter((row) => !row.passed)) {
    const where = row.line !== null ? `line ${row.line}` : row.id;
    const question = row.question.length > 80 ? `${row.question.slice(0, 79)}…` : row.question;
    lines.push(`FAILED ${where} (${row.expectation}): ${question.replace(/\s+/g, " ")}`, `  ${row.failure}`);
  }
  if (lines.length > 0) lines.push("");
  const passed = rows.filter((row) => row.passed).length;
  lines.push(
    `${rows.length} tests: ${passed} passed, ${rows.length - passed} failed (${percent(passed, rows.length)} passed)`,
  );
  const expectations = unique(rows.map((row) => row.expectation));
  lines.push(
    `By expectation: ${expectations
      .map((expectation) => {
        const of = rows.filter((row) => row.expectation === expectation);
        return `${expectation} ${of.filter((row) => row.passed).length}/${of.length}`;
      })
      .join(" · ")}`,
  );
  const outcomes = unique(rows.map((row) => row.outcome));
  lines.push(
    `Outcomes: ${outcomes.map((outcome) => `${outcome} ${rows.filter((row) => row.outcome === outcome).length}`).join(" · ")}`,
  );
  const withUrl = rows.filter((row) => row.expectedPageCited !== null);
  if (withUrl.length > 0) {
    const searched = withUrl.filter((row) => row.expectedPageFound !== null);
    const found = searched.filter((row) => row.expectedPageFound).length;
    const cited = withUrl.filter((row) => row.expectedPageCited).length;
    const unsearched = withUrl.length - searched.length;
    lines.push(
      `Expected page (${withUrl.length} tests): found in ${found} of ${searched.length} searches (${percent(found, searched.length)}), cited ${cited} (${percent(cited, withUrl.length)})${unsearched > 0 ? `; no search in ${unsearched}` : ""}`,
    );
  }
  const input = rows.reduce((sum, row) => sum + row.inputTokens, 0);
  const output = rows.reduce((sum, row) => sum + row.outputTokens, 0);
  const seconds = rows.reduce((sum, row) => sum + row.totalMs, 0) / rows.length / 1000;
  lines.push(`Tokens: ${input} in, ${output} out · ${seconds.toFixed(1)} s per test`);
  return `${lines.join("\n")}\n`;
}

/** `--agent <id>`, required by every tests command. */
function agentOf(values: Record<string, unknown>): string {
  if (typeof values.agent !== "string") throw new UsageError("--agent <id> is required.", USAGE);
  return entityId(values.agent);
}

/**
 * `cli tests run`: the agent's saved tests, as the page's "Run all" runs them
 * (the results are saved and the run goes into the history), or tests from
 * stdin, which are not saved: a test set generated from the knowledge pages,
 * run before and after a change. Four tests run at a time. Returns the exit
 * code; failed tests are not an error.
 */
async function run(args: string[], io: CliIo): Promise<number> {
  const values = parse(
    args,
    { agent: { type: "string" }, stdin: { type: "boolean" }, json: { type: "boolean" } },
    USAGE,
  );
  const agentId = agentOf(values);
  const db = getDb();
  const rows: TestRow[] = [];
  let total = 0;
  const progress = (row: TestRow) => {
    rows.push(row);
    io.err(`${rows.length}/${total} ${row.passed ? "passed" : "failed"}\n`);
  };

  if (values.stdin) {
    const cases = casesOf(await io.readStdin());
    const runtime = await testRuntime(db, agentId);
    total = cases.length;
    const ordered = await inParallel(cases, 4, async ({ line, test }) => {
      const row = rowOf(
        { id: null, line, question: test.question, expectation: test.expectation },
        test.expectedUrl ?? null,
        await runCase(runtime, test),
      );
      progress(row);
      return row;
    });
    rows.splice(0, rows.length, ...ordered);
    io.out(values.json ? `${JSON.stringify(rows, null, 2)}\n` : summary(rows));
    return 0;
  }

  const order: number[] = [];
  const started = await startTestRun(db, agentId, "cli", {
    onRun: (index, test, caseRun) => {
      order.push(index);
      progress(
        rowOf(
          { id: test.id, line: null, question: test.question, expectation: test.expectation },
          test.expectedUrl,
          caseRun,
        ),
      );
    },
  });
  total = started.run.total;
  const finished = await started.finished;
  const sorted = rows.map((row, position) => ({ row, index: order[position]! }));
  sorted.sort((a, b) => a.index - b.index);
  const ordered = sorted.map(({ row }) => row);
  io.out(values.json ? `${JSON.stringify(ordered, null, 2)}\n` : summary(ordered));
  if (finished.status !== "done") {
    io.err(`The run did not finish: ${finished.error ?? finished.status}\n`);
    return 1;
  }
  return 0;
}

/** `cli tests import`: saves the tests on stdin as the agent's saved tests, skipping those it has. */
async function importTests(args: string[], io: CliIo): Promise<number> {
  const agentId = agentOf(parse(args, { agent: { type: "string" } }, USAGE));
  const cases = casesOf(await io.readStdin());
  const db = getDb();
  await loadAgent(db, agentId);
  const key = (question: string, headline: string | null | undefined) => `${headline ?? ""}\n${question}`;
  const saved = await db
    .select({ question: agentTests.question, headline: agentTests.headline })
    .from(agentTests)
    .where(eq(agentTests.agentId, agentId));
  const known = new Set(saved.map((test) => key(test.question, test.headline)));
  const fresh: TestCase[] = [];
  for (const { test } of cases) {
    const id = key(test.question, test.headline);
    if (known.has(id)) continue;
    known.add(id);
    fresh.push(test);
  }
  // One at a time, so the saved order (by creation time) follows the lines.
  for (const test of fresh) {
    await db.insert(agentTests).values({
      agentId,
      ...testColumns({
        question: test.question,
        expectation: test.expectation,
        expectedUrl: test.expectedUrl ?? null,
        headline: test.headline ?? null,
        mentioned: test.mentioned,
      }),
    });
  }
  io.out(`Saved ${fresh.length} tests; ${cases.length - fresh.length} were saved already.\n`);
  return 0;
}

/** `cli tests history`: the agent's runs, newest first. */
async function history(args: string[], io: CliIo): Promise<number> {
  const values = parse(args, { agent: { type: "string" }, json: { type: "boolean" } }, USAGE);
  const list = await listTestRuns(getDb(), agentOf(values));
  if (values.json) {
    io.out(`${JSON.stringify(list, null, 2)}\n`);
    return 0;
  }
  const lines = [`Automatic runs: ${list.schedule}`];
  if (list.items.length === 0) lines.push("No runs yet.");
  for (const item of list.items) {
    const when = item.startedAt.slice(0, 16).replace("T", " ");
    const result =
      item.status === "running"
        ? `running, ${item.done} of ${item.total} done`
        : item.status === "done"
          ? `${item.passed} of ${item.total} passed (${percent(item.passed, item.total)})`
          : `${item.status}${item.error ? `: ${item.error}` : ""}`;
    const pages =
      item.status === "done" && item.expectedTotal > 0
        ? `, expected page found in ${item.expectedFound} of ${item.expectedSearched} searches, cited ${item.expectedCited} of ${item.expectedTotal}`
        : "";
    lines.push(`${when} UTC  ${item.trigger.padEnd(8)}  ${result}${pages}`);
  }
  io.out(`${lines.join("\n")}\n`);
  return 0;
}

/** `cli tests schedule`: shows or sets how often the bot runs the saved tests. */
async function schedule(args: string[], io: CliIo): Promise<number> {
  const values = parse(args, { agent: { type: "string" }, set: { type: "string" } }, USAGE);
  const agentId = agentOf(values);
  if (values.set === undefined) {
    io.out(`${(await loadAgent(getDb(), agentId)).testSchedule}\n`);
    return 0;
  }
  const parsed = testScheduleSchema.safeParse(values.set);
  if (!parsed.success) throw new UsageError("--set takes off, weekly or monthly.", USAGE);
  io.out(`${await setTestSchedule(operator("cli tests schedule"), agentId, parsed.data)}\n`);
  return 0;
}

/** `cli tests …`. Returns the exit code. */
export async function testsCommand(args: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  switch (command) {
    case "run":
      return run(rest, io);
    case "import":
      return importTests(rest, io);
    case "history":
      return history(rest, io);
    case "schedule":
      return schedule(rest, io);
    default:
      throw new UsageError("Unknown tests command.", USAGE);
  }
}

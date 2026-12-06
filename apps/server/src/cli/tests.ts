import { testCaseSchema, type TestCase, type TestExpectation } from "@support-agent/shared/api/agents";
import { pageOf } from "../agent/reply";
import { AppError } from "../http/errors";
import { getDb } from "../db/client";
import { entityId } from "../http/json";
import { inParallel, runCase, runSavedTests, testRuntime, type CaseRun } from "../modules/agents";
import { UsageError, type CliIo } from "./io";
import { parse } from "./settings";

const USAGE = "cli tests run --agent <id> [--stdin] [--json]";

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

/**
 * `cli tests run`: the agent's saved tests, as the page's "Run all" runs them
 * (the results are saved), or tests from stdin, which are not saved: a test
 * set generated from the knowledge pages, run before and after a change.
 * Four tests run at a time. Returns the exit code; failed tests are not an error.
 */
export async function testsCommand(args: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  if (command !== "run") throw new UsageError("Unknown tests command.", USAGE);
  const values = parse(
    rest,
    { agent: { type: "string" }, stdin: { type: "boolean" }, json: { type: "boolean" } },
    USAGE,
  );
  if (typeof values.agent !== "string") throw new UsageError("--agent <id> is required.", USAGE);
  const agentId = entityId(values.agent);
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
  } else {
    const result = await runSavedTests(db, agentId, {
      onStart: (count) => (total = count),
      onRun: (test, run) =>
        progress(
          rowOf(
            { id: test.id, line: null, question: test.question, expectation: test.expectation },
            test.expectedUrl,
            run,
          ),
        ),
    });
    if (result.tests.length === 0) throw new AppError(404, "no_tests", "The agent has no saved tests");
    const order = new Map(result.tests.map((test, index) => [test.id, index]));
    rows.sort((a, b) => order.get(a.id!)! - order.get(b.id!)!);
  }
  io.out(values.json ? `${JSON.stringify(rows, null, 2)}\n` : summary(rows));
  return 0;
}

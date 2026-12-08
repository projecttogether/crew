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

const USAGE = `cli tests run --agent <id> [--stdin] [--repeat <1-5>] [--json]
       cli tests import --agent <id>     (tests on stdin)
       cli tests history --agent <id> [--json]
       cli tests schedule --agent <id> [--set off|weekly|monthly]`;

/** What `--json` prints for one test. */
export type TestRow = {
  /** The saved test's ID, or the line on stdin. */
  id: string | null;
  line: number | null;
  /** The round of `--repeat`, from 1. */
  round: number;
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
  /** With evidence: whether a passage the model got contains it; null without evidence or a search. */
  evidenceFound: boolean | null;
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
  round: number,
): TestRow {
  const { result } = run;
  return {
    ...test,
    round,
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
    evidenceFound: run.evidenceFound,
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

const where = (row: TestRow) => (row.line !== null ? `line ${row.line}` : row.id);
const shortQuestion = (row: TestRow) =>
  (row.question.length > 80 ? `${row.question.slice(0, 79)}…` : row.question).replace(/\s+/g, " ");

/** The summary for the terminal: failures, then the counts. */
function summary(rows: TestRow[]): string {
  const lines: string[] = [];
  for (const row of rows.filter((row) => !row.passed)) {
    lines.push(`FAILED ${where(row)} (${row.expectation}): ${shortQuestion(row)}`, `  ${row.failure}`);
  }
  if (lines.length > 0) lines.push("");
  const passed = rows.filter((row) => row.passed).length;
  lines.push(
    `${rows.length} tests: ${passed} passed, ${rows.length - passed} failed (${percent(passed, rows.length)} passed)`,
    ...counts(rows),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * The summary of `--repeat`: the tests that failed in every round, those
 * that passed only in some (the model's variance), then each round's result
 * and the counts over all rounds.
 */
export function repeatSummary(rounds: TestRow[][]): string {
  const lines: string[] = [];
  // Each test's rows: by its ID or line, as a cut-short round has fewer.
  const runsOf = new Map<string, TestRow[]>();
  for (const row of rounds.flat()) {
    const key = row.id ?? `line ${row.line}`;
    runsOf.set(key, [...(runsOf.get(key) ?? []), row]);
  }
  const byTest = [...runsOf.values()];
  // In every round: only tests every round ran.
  const everyRound = byTest.filter((runs) => runs.length === rounds.length);
  const failed = everyRound.filter((runs) => runs.every((row) => !row.passed));
  const unstable = byTest.filter((runs) => runs.some((row) => row.passed) && runs.some((row) => !row.passed));
  for (const runs of failed) {
    const row = runs[runs.length - 1]!;
    lines.push(`FAILED ${where(row)} (${row.expectation}): ${shortQuestion(row)}`, `  ${row.failure}`);
  }
  for (const runs of unstable) {
    const row = runs.find((run) => !run.passed)!;
    const passed = runs.filter((run) => run.passed).length;
    lines.push(
      `UNSTABLE ${where(row)} (${row.expectation}, passed ${passed} of ${runs.length}): ${shortQuestion(row)}`,
      `  ${row.failure}`,
    );
  }
  if (lines.length > 0) lines.push("");
  const passedPerRound = rounds.map((round) => round.filter((row) => row.passed).length);
  const passed = passedPerRound.reduce((sum, count) => sum + count, 0);
  const mean = passed / rounds.length;
  const always = everyRound.filter((runs) => runs.every((row) => row.passed));
  // A round cut short, or saved tests changed between rounds: each round's own count.
  const sizes = rounds.map((round) => round.length);
  const even = sizes.every((size) => size === byTest.length);
  const perRound = even
    ? passedPerRound.join(", ")
    : passedPerRound.map((count, index) => `${count} of ${sizes[index]}`).join(", ");
  const partial = byTest.length - everyRound.length;
  lines.push(
    `${rounds.length} rounds of ${byTest.length} tests: ${perRound} passed (mean ${mean.toFixed(1)}, ${percent(passed, rounds.flat().length)})`,
    `In every round: ${always.length} passed, ${failed.length} failed; ${unstable.length} unstable${partial > 0 ? `; ${partial} not run in every round` : ""}`,
    `Over all rounds:`,
    ...counts(rounds.flat()).map((line) => `  ${line}`),
  );
  return `${lines.join("\n")}\n`;
}

/** The counts: passed per expectation, the outcomes, the expected pages, the evidence, the tokens. */
function counts(rows: TestRow[]): string[] {
  const lines: string[] = [];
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
  const withEvidence = rows.filter((row) => row.evidenceFound !== null);
  if (withEvidence.length > 0) {
    const found = withEvidence.filter((row) => row.evidenceFound).length;
    lines.push(
      `Evidence: in the passages the model got in ${found} of ${withEvidence.length} searches (${percent(found, withEvidence.length)})`,
    );
  }
  const input = rows.reduce((sum, row) => sum + row.inputTokens, 0);
  const output = rows.reduce((sum, row) => sum + row.outputTokens, 0);
  const seconds = rows.reduce((sum, row) => sum + row.totalMs, 0) / rows.length / 1000;
  lines.push(`Tokens: ${input} in, ${output} out · ${seconds.toFixed(1)} s per test`);
  return lines;
}

/** `--agent <id>`, required by every tests command. */
function agentOf(values: Record<string, unknown>): string {
  if (typeof values.agent !== "string") throw new UsageError("--agent <id> is required.", USAGE);
  return entityId(values.agent);
}

/** `--repeat`: how many rounds, 1 to 5. */
function roundsOf(value: unknown): number {
  if (value === undefined) return 1;
  const rounds = typeof value === "string" && /^[1-5]$/.test(value) ? Number(value) : NaN;
  if (Number.isNaN(rounds)) throw new UsageError("--repeat takes a number from 1 to 5.", USAGE);
  return rounds;
}

/**
 * `cli tests run`: the agent's saved tests, as the page's "Run all" runs them
 * (the results are saved and the run goes into the history), or tests from
 * stdin, which are not saved: a test set generated from the knowledge pages,
 * run before and after a change. Four tests run at a time. `--repeat` runs
 * them in several rounds (saved tests: one stored run each), to tell a change
 * from the model's variance. Returns the exit code; failed tests are not an
 * error.
 */
async function run(args: string[], io: CliIo): Promise<number> {
  const values = parse(
    args,
    {
      agent: { type: "string" },
      stdin: { type: "boolean" },
      repeat: { type: "string" },
      json: { type: "boolean" },
    },
    USAGE,
  );
  const agentId = agentOf(values);
  const repeat = roundsOf(values.repeat);
  const db = getDb();
  const rounds: TestRow[][] = [];
  let done = 0;
  let total = 0;
  const progress = (row: TestRow) => {
    done += 1;
    io.err(`${done}/${total} ${row.passed ? "passed" : "failed"}\n`);
  };
  const print = () => {
    io.out(
      values.json
        ? `${JSON.stringify(rounds.flat(), null, 2)}\n`
        : rounds.length === 1
          ? summary(rounds[0]!)
          : repeatSummary(rounds),
    );
  };

  if (values.stdin) {
    const cases = casesOf(await io.readStdin());
    const runtime = await testRuntime(db, agentId);
    total = cases.length * repeat;
    for (let round = 1; round <= repeat; round += 1) {
      rounds.push(
        await inParallel(cases, 4, async ({ line, test }) => {
          const row = rowOf(
            { id: null, line, question: test.question, expectation: test.expectation },
            test.expectedUrl ?? null,
            await runCase(runtime, test),
            round,
          );
          progress(row);
          return row;
        }),
      );
    }
    print();
    return 0;
  }

  for (let round = 1; round <= repeat; round += 1) {
    const rows: { row: TestRow; index: number }[] = [];
    const started = await startTestRun(db, agentId, "cli", {
      onRun: (index, test, caseRun) => {
        const row = rowOf(
          { id: test.id, line: null, question: test.question, expectation: test.expectation },
          test.expectedUrl,
          caseRun,
          round,
        );
        rows.push({ row, index });
        progress(row);
      },
    });
    total = started.run.total * repeat;
    const finished = await started.finished;
    rows.sort((a, b) => a.index - b.index);
    rounds.push(rows.map(({ row }) => row));
    if (finished.status !== "done") {
      print();
      io.err(`The run did not finish: ${finished.error ?? finished.status}\n`);
      return 1;
    }
  }
  print();
  return 0;
}

/** A test from stdin as a saved test's columns. */
const columnsOf = (test: TestCase) =>
  testColumns({
    question: test.question,
    expectation: test.expectation,
    expectedUrl: test.expectedUrl ?? null,
    mustSay: test.mustSay ?? [],
    evidence: test.evidence ?? null,
    headline: test.headline ?? null,
    mentioned: test.mentioned,
  });

/**
 * `cli tests import`: saves the tests on stdin as the agent's saved tests.
 * A test it has (same question and headline) is skipped, or, when only its
 * phrases or evidence differ, gets those: a set imported before them gains
 * them without losing its runs.
 */
async function importTests(args: string[], io: CliIo): Promise<number> {
  const agentId = agentOf(parse(args, { agent: { type: "string" } }, USAGE));
  const cases = casesOf(await io.readStdin());
  const db = getDb();
  await loadAgent(db, agentId);
  const key = (question: string, headline: string | null | undefined) => `${headline ?? ""}\n${question}`;
  const saved = await db
    .select({
      id: agentTests.id,
      question: agentTests.question,
      headline: agentTests.headline,
      expectation: agentTests.expectation,
      mustSay: agentTests.mustSay,
      evidence: agentTests.evidence,
    })
    .from(agentTests)
    .where(eq(agentTests.agentId, agentId));
  const known = new Map(saved.map((test) => [key(test.question, test.headline), test]));
  const fresh: TestCase[] = [];
  const changed: { id: string; mustSay: string[]; evidence: string | null }[] = [];
  const seen = new Set<string>();
  for (const { test } of cases) {
    const id = key(test.question, test.headline);
    if (seen.has(id)) continue;
    seen.add(id);
    const existing = known.get(id);
    if (!existing) {
      fresh.push(test);
      continue;
    }
    // Phrases and evidence only for "answer", as the saved test keeps them;
    // a line without them keeps the saved ones.
    const columns = columnsOf({
      ...test,
      expectation: existing.expectation as TestCase["expectation"],
      mustSay: test.mustSay ?? existing.mustSay,
      evidence: test.evidence === undefined ? existing.evidence : test.evidence,
    });
    if (
      JSON.stringify([columns.mustSay, columns.evidence]) !==
      JSON.stringify([existing.mustSay, existing.evidence])
    ) {
      changed.push({ id: existing.id, mustSay: columns.mustSay, evidence: columns.evidence });
    }
  }
  // One at a time, so the saved order (by creation time) follows the lines.
  for (const test of fresh) {
    await db.insert(agentTests).values({ agentId, ...columnsOf(test) });
  }
  // New phrases can change the verdict: the last result goes, as when the test is edited.
  for (const test of changed) {
    await db
      .update(agentTests)
      .set({
        mustSay: test.mustSay,
        evidence: test.evidence,
        lastRunAt: null,
        lastPassed: null,
        lastOutcome: null,
        lastAnswer: null,
        lastFailure: null,
        updatedAt: new Date(),
      })
      .where(eq(agentTests.id, test.id));
  }
  const updated = changed.length > 0 ? ` Updated the phrases or evidence of ${changed.length} of them.` : "";
  io.out(`Saved ${fresh.length} tests; ${cases.length - fresh.length} were saved already.${updated}\n`);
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
    const evidence =
      item.status === "done" && item.evidenceSearched > 0
        ? `, evidence found in ${item.evidenceFound} of ${item.evidenceSearched} searches`
        : "";
    lines.push(`${when} UTC  ${item.trigger.padEnd(8)}  ${result}${pages}${evidence}`);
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

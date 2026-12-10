import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { eq } from "drizzle-orm";
import { DEFAULT_INSTRUCTIONS, type AgentInput } from "@crew/shared/api/agents";
import { DEFAULT_SEARCH_API_CONFIG } from "@crew/shared/api/knowledge";
import { CONFIG_CHANNEL } from "../core/config-events";
import { getDb } from "../db/client";
import { auditLog, testRuns } from "../db/schema";
import { createUser, request, resetDatabase } from "../test/helpers";
import { TEST_DATABASE_URL } from "../test/env";
import { setLlmClientFactoryForTests, type LlmClient } from "../llm";
import { runDueTests } from "../bot/scheduled-tests";
import { settledTestRuns, startTestRun } from "./test-runs";

vi.mock("../auth/resolve", async () => {
  const { eq: equals } = await import("drizzle-orm");
  const { users } = await import("../db/schema");
  return {
    resolvePrincipal: async (db: ReturnType<typeof getDb>, headers: Headers) => {
      const id = headers.get("x-test-user");
      if (!id) return null;
      const [user] = await db.select().from(users).where(equals(users.id, id));
      return user?.isActive
        ? { kind: "user", id: user.id, email: user.email, name: user.name, role: user.role, image: null }
        : null;
    },
  };
});

/** What the fake model answers; tests change it between runs. */
let answer: () => Promise<{ status: string; answer: string; citedRefs: string[] }>;
const requests: string[] = [];

beforeEach(async () => {
  await resetDatabase();
  requests.length = 0;
  answer = async () => ({ status: "answered", answer: "Floor 2.", citedRefs: ["S1"] });
  setLlmClientFactoryForTests((): LlmClient => ({
    async chatJson(call) {
      const text = JSON.stringify(call.messages);
      requests.push(text);
      if (call.schemaName === "triage") {
        return {
          text: JSON.stringify({ respond: true, reason: "A question", searchQueries: ["printer"] }),
          inputTokens: 10,
          outputTokens: 1,
          refused: false,
        };
      }
      return { text: JSON.stringify(await answer()), inputTokens: 20, outputTokens: 2, refused: false };
    },
    async chatTools() {
      throw new Error("no tool calls in this test");
    },
    async listModels() {
      return [];
    },
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ results: [{ title: "Printers", url: "https://it.example.org/p", text: "Floor 2" }] }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  setLlmClientFactoryForTests(null);
});

function agentInput(overrides: Partial<AgentInput> = {}): AgentInput {
  return {
    name: "IT support",
    enabled: false,
    instructions: DEFAULT_INSTRUCTIONS,
    providerId: null,
    model: "",
    fallbackProviderId: null,
    fallbackModel: null,
    replyMode: "questions",
    followUpsInThreads: false,
    noAnswerMode: "escalate",
    escalationMessage: "Ask the IT team.",
    headlineThreads: false,
    headlineMessage: "",
    displayName: null,
    iconUrl: null,
    readImages: false,
    channels: [],
    knowledgeSourceIds: [],
    role: "support",
    githubRepository: null,
    contextFiles: [],
    additionalRepositories: [],
    watchThreads: true,
    ...overrides,
  };
}

/** An agent with a model, a knowledge source and two saved tests. */
async function setup() {
  const admin = await createUser("admin");
  const provider = await request("POST", "/api/v1/providers", {
    userId: admin.id,
    body: { name: "OpenAI", kind: "openai", apiKey: "sk-test-key-0000" },
  });
  const source = await request("POST", "/api/v1/knowledge-sources", {
    userId: admin.id,
    body: { name: "KB", kind: "search_api", config: DEFAULT_SEARCH_API_CONFIG, secret: "token" },
  });
  const agent = await request("POST", "/api/v1/agents", {
    userId: admin.id,
    body: agentInput({ providerId: provider.body.id, model: "m1", knowledgeSourceIds: [source.body.id] }),
  });
  const id: string = agent.body.id;
  const printer = await request("POST", `/api/v1/agents/${id}/tests`, {
    userId: admin.id,
    body: {
      question: "Where is the printer?",
      expectation: "answer",
      expectedUrl: "https://it.example.org/p",
    },
  });
  const reply = await request("POST", `/api/v1/agents/${id}/tests`, {
    userId: admin.id,
    body: {
      question: "It prints nothing",
      expectation: "answer",
      expectedUrl: null,
      headline: "Printer question",
      mentioned: true,
    },
  });
  return { admin, id, printerTestId: printer.body.id as string, replyTest: reply.body };
}

async function runAll(userId: string, id: string) {
  const started = await request("POST", `/api/v1/agents/${id}/test-runs`, { userId, body: {} });
  expect(started.status).toBe(202);
  await settledTestRuns();
  return (await request("GET", `/api/v1/agents/${id}/test-runs/${started.body.id}`, { userId })).body;
}

describe("test runs", () => {
  it("saves a reply under a headline and runs it as one", async () => {
    const { admin, id, replyTest } = await setup();
    expect(replyTest).toMatchObject({ headline: "Printer question", mentioned: true, expectedUrl: null });
    const run = await runAll(admin.id, id);
    expect(run).toMatchObject({ status: "done", passed: 2 });
    expect(
      requests.some((text) => text.includes("Printer question") && text.includes("It prints nothing")),
    ).toBe(true);
  });

  it("compares a run with the one before", async () => {
    const { admin, id, printerTestId } = await setup();
    const first = await runAll(admin.id, id);
    expect(first).toMatchObject({ passed: 2, previous: null, changes: [] });

    answer = async () => ({ status: "no_answer", answer: "", citedRefs: [] });
    const second = await runAll(admin.id, id);
    expect(second).toMatchObject({
      passed: 0,
      expectedTotal: 1,
      expectedFound: 1,
      expectedCited: 0,
      previous: { id: first.id, passed: 2 },
    });
    expect(second.changes.map((change: { testId: string; passed: boolean }) => change.passed)).toEqual([
      false,
      false,
    ]);
    expect(second.changes[0]).toMatchObject({
      testId: printerTestId,
      failure: "The agent found no answer",
    });
    // A failed run between them and another agent's run don't count as the run before.
    const between = new Date((Date.parse(first.startedAt) + Date.parse(second.startedAt)) / 2);
    const other = await request("POST", "/api/v1/agents", { userId: admin.id, body: agentInput() });
    await getDb()
      .insert(testRuns)
      .values([
        { agentId: id, trigger: "manual", status: "failed", total: 2, passed: 1, startedAt: between },
        {
          agentId: other.body.id,
          trigger: "manual",
          status: "done",
          total: 9,
          passed: 9,
          startedAt: between,
        },
      ]);
    const list = await request("GET", `/api/v1/agents/${id}/test-runs`, { userId: admin.id });
    expect(
      list.body.items.map((item: { status: string; passed: number; previousPassed: number | null }) => [
        item.status,
        item.passed,
        item.previousPassed,
      ]),
    ).toEqual([
      ["done", 0, 2],
      ["failed", 1, 2],
      ["done", 2, null],
    ]);
  });

  it("runs one run per agent at a time and refuses without a model", async () => {
    const { admin, id, printerTestId } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = async () => {
      await gate;
      return { status: "answered", answer: "Floor 2.", citedRefs: ["S1"] };
    };
    const first = await request("POST", `/api/v1/agents/${id}/test-runs`, { userId: admin.id, body: {} });
    expect(first.status).toBe(202);
    const second = await request("POST", `/api/v1/agents/${id}/test-runs`, { userId: admin.id, body: {} });
    expect(second.status).toBe(409);
    expect(second.body.error.message).toBe("The agent's tests are running already");
    // A test deleted while the run goes still counts in it.
    expect(
      (await request("DELETE", `/api/v1/agents/${id}/tests/${printerTestId}`, { userId: admin.id })).status,
    ).toBe(200);
    release();
    await settledTestRuns();
    const done = await request("GET", `/api/v1/agents/${id}/test-runs/${first.body.id}`, {
      userId: admin.id,
    });
    expect(done.body).toMatchObject({ status: "done", total: 2, done: 2, passed: 2 });

    const other = await request("POST", "/api/v1/agents", { userId: admin.id, body: agentInput() });
    const none = await request("POST", `/api/v1/agents/${other.body.id}/test-runs`, {
      userId: admin.id,
      body: {},
    });
    expect(none.status).toBe(409); // no model comes first
  });

  it("keeps an edited test's state and leaves it out of the comparison", async () => {
    const { admin, id, printerTestId } = await setup();
    await runAll(admin.id, id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = async () => {
      await gate;
      return { status: "no_answer", answer: "", citedRefs: [] };
    };
    const started = await request("POST", `/api/v1/agents/${id}/test-runs`, { userId: admin.id, body: {} });
    await request("PUT", `/api/v1/agents/${id}/tests/${printerTestId}`, {
      userId: admin.id,
      body: { question: "Where is the printer on floor 3?", expectation: "answer", expectedUrl: null },
    });
    release();
    await settledTestRuns();
    const tests = await request("GET", `/api/v1/agents/${id}/tests`, { userId: admin.id });
    expect(tests.body.items[0]).toMatchObject({
      question: "Where is the printer on floor 3?",
      lastRunAt: null,
      lastPassed: null,
    });
    const detail = await request("GET", `/api/v1/agents/${id}/test-runs/${started.body.id}`, {
      userId: admin.id,
    });
    // The run counts the test as it ran it.
    expect(detail.body.results[0]).toMatchObject({ question: "Where is the printer?", passed: false });
    expect(detail.body.changes).toHaveLength(2);

    // The next run compares only the test that stayed the same.
    const third = await runAll(admin.id, id);
    expect(third.changes).toEqual([]);
    answer = async () => ({ status: "answered", answer: "Floor 2.", citedRefs: ["S1"] });
    const fourth = await runAll(admin.id, id);
    expect(fourth.changes.map((change: { question: string }) => change.question)).toEqual([
      "Where is the printer on floor 3?",
      "It prints nothing",
    ]);
  });

  it("writes nothing more once its run was marked interrupted", async () => {
    const { admin, id } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = async () => {
      await gate;
      return { status: "answered", answer: "Floor 2.", citedRefs: ["S1"] };
    };
    const started = await request("POST", `/api/v1/agents/${id}/test-runs`, { userId: admin.id, body: {} });
    // As markInterrupted does after 15 minutes without progress.
    await getDb().update(testRuns).set({ status: "interrupted" }).where(eq(testRuns.id, started.body.id));
    release();
    await settledTestRuns();
    const [row] = await getDb().select().from(testRuns).where(eq(testRuns.id, started.body.id));
    expect(row).toMatchObject({ status: "interrupted", done: 0, passed: 0, results: [] });
    const tests = await request("GET", `/api/v1/agents/${id}/tests`, { userId: admin.id });
    expect(tests.body.items.map((test: { lastRunAt: string | null }) => test.lastRunAt)).toEqual([
      null,
      null,
    ]);
  });

  it("ends a run quietly when its agent is deleted meanwhile", async () => {
    const { admin, id } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = async () => {
      await gate;
      return { status: "answered", answer: "Floor 2.", citedRefs: ["S1"] };
    };
    const { finished } = await startTestRun(getDb(), id, "manual");
    expect((await request("DELETE", `/api/v1/agents/${id}`, { userId: admin.id })).status).toBe(200);
    release();
    expect(await finished).toMatchObject({ status: "interrupted", done: 0 });
    expect(await getDb().select().from(testRuns)).toEqual([]);
  });

  it("shows a run whose process stopped as interrupted", async () => {
    const { admin, id } = await setup();
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    await getDb()
      .insert(testRuns)
      .values({ agentId: id, trigger: "manual", total: 2, done: 1, startedAt: hourAgo, updatedAt: hourAgo });
    const list = await request("GET", `/api/v1/agents/${id}/test-runs`, { userId: admin.id });
    expect(list.body.items).toMatchObject([{ status: "interrupted", done: 1 }]);
    // An interrupted run does not block the next one.
    expect((await runAll(admin.id, id)).status).toBe("done");
  });

  it("sets how often the bot runs the tests", async () => {
    const { admin, id } = await setup();
    const editor = await createUser("editor");
    const listener = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await listener.connect();
    try {
      const notified = new Promise<string>((resolve) =>
        listener.once("notification", (message) => resolve(message.channel)),
      );
      await listener.query(`listen ${CONFIG_CHANNEL}`);
      const saved = await request("PUT", `/api/v1/agents/${id}/test-schedule`, {
        userId: editor.id,
        body: { schedule: "monthly" },
      });
      expect(saved.body).toEqual({ schedule: "monthly" });
      // The running bot is told, as for every setting it uses.
      expect(await notified).toBe(CONFIG_CHANNEL);
    } finally {
      await listener.end();
    }
    const list = await request("GET", `/api/v1/agents/${id}/test-runs`, { userId: admin.id });
    expect(list.body.schedule).toBe("monthly");
    const agent = await request("GET", `/api/v1/agents/${id}`, { userId: admin.id });
    expect(agent.body).toMatchObject({ testSchedule: "monthly", version: 1 });
    const entries = await getDb().select().from(auditLog).where(eq(auditLog.action, "agent.test_schedule"));
    expect(entries[0]?.summary).toBe('Set the automatic test runs of agent "IT support" to monthly');
    expect(
      (
        await request("PUT", `/api/v1/agents/${id}/test-schedule`, {
          userId: editor.id,
          body: { schedule: "daily" },
        })
      ).status,
    ).toBe(422);
  });
});

describe("runDueTests", () => {
  it("runs due tests, reports them, and waits for the next due time", async () => {
    const { admin, id } = await setup();
    const messages: string[] = [];
    const notify = async (text: string) => void messages.push(text);

    await runDueTests(getDb(), notify);
    expect(messages).toEqual([]); // the schedule is off

    await request("PUT", `/api/v1/agents/${id}/test-schedule`, {
      userId: admin.id,
      body: { schedule: "weekly" },
    });
    await runDueTests(getDb(), notify);
    expect(await getDb().select().from(testRuns)).toMatchObject([
      { trigger: "schedule", status: "done", passed: 2 },
    ]);
    expect(messages).toEqual([
      `:test_tube: *IT support* passed 2 of 2 saved tests (100 %) in the weekly run. <http://localhost:3000/agents/${id}?tab=test|Test runs>`,
    ]);

    await runDueTests(getDb(), notify);
    expect(await getDb().select().from(testRuns)).toHaveLength(1);

    // A week later, with a worse model.
    answer = async () => ({ status: "no_answer", answer: "", citedRefs: [] });
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60_000);
    await getDb().update(testRuns).set({ startedAt: weekAgo });
    await runDueTests(getDb(), notify);
    expect(messages[1]).toContain(
      `passed 0 of 2 saved tests (0 %) in the weekly run, 2 fewer than on ${weekAgo.toISOString().slice(0, 10)} (2 of 2). Newly failing: 2, newly passing: 0.`,
    );
  });

  it("runs a due run once when two bot processes check at the same time", async () => {
    const { admin, id } = await setup();
    await request("PUT", `/api/v1/agents/${id}/test-schedule`, {
      userId: admin.id,
      body: { schedule: "weekly" },
    });
    const messages: string[] = [];
    const notify = async (text: string) => void messages.push(text);
    await Promise.all([runDueTests(getDb(), notify), runDueTests(getDb(), notify)]);
    expect(await getDb().select().from(testRuns)).toHaveLength(1);
    expect(messages).toHaveLength(1);

    // Without a model, both would store a failed run.
    await getDb().delete(testRuns);
    const agent = await request("GET", `/api/v1/agents/${id}`, { userId: admin.id });
    await request("PUT", `/api/v1/agents/${id}`, {
      userId: admin.id,
      body: {
        ...agentInput({ knowledgeSourceIds: agent.body.knowledgeSourceIds }),
        version: agent.body.version,
      },
    });
    await Promise.all([runDueTests(getDb(), notify), runDueTests(getDb(), notify)]);
    expect((await getDb().select().from(testRuns)).map((run) => run.status)).toEqual(["failed"]);
    expect(messages).toHaveLength(2);
  });

  it("stores a run that could not start and tries again only when due", async () => {
    const { admin, id } = await setup();
    await request("PUT", `/api/v1/agents/${id}/test-schedule`, {
      userId: admin.id,
      body: { schedule: "monthly" },
    });
    // An interrupted run is run again.
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    await getDb()
      .insert(testRuns)
      .values({ agentId: id, trigger: "schedule", total: 2, startedAt: hourAgo, updatedAt: hourAgo });
    setLlmClientFactoryForTests(null);
    const agent = await request("GET", `/api/v1/agents/${id}`, { userId: admin.id });
    await request("PUT", `/api/v1/agents/${id}`, {
      userId: admin.id,
      body: {
        ...agentInput({ knowledgeSourceIds: agent.body.knowledgeSourceIds }),
        version: agent.body.version,
      },
    });
    const messages: string[] = [];
    await runDueTests(getDb(), async (text) => void messages.push(text));
    const runs = await getDb().select().from(testRuns).orderBy(testRuns.startedAt);
    expect(runs.map((run) => run.status)).toEqual(["interrupted", "failed"]);
    expect(runs[1]).toMatchObject({ error: "Choose a provider and a model for this agent first", total: 2 });
    expect(messages).toEqual([
      `:warning: The monthly test run of *IT support* did not finish: Choose a provider and a model for this agent first. <http://localhost:3000/agents/${id}?tab=test|Test runs>`,
    ]);
    await runDueTests(getDb(), async (text) => void messages.push(text));
    expect(messages).toHaveLength(1);
  });
});

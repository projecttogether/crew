import { Hono } from "hono";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  agentInputSchema,
  agentTestInputSchema,
  agentUpdateSchema,
  previewInputSchema,
  type Agent,
  type AgentInput,
  type AgentRole,
  type AgentTest,
  type AgentTestInput,
  type AgentUpdate,
  type NoAnswerMode,
  type Outcome,
  type PreviewResult,
  type ReplyMode,
  type TestCase,
} from "@crew/shared/api/agents";
import type { RepositoryStatusList } from "@crew/shared/api/github";
import { getDb, type DbOrTx, type Tx } from "../db/client";
import {
  agentChannels,
  agentKnowledgeSources,
  agents,
  agentTests,
  knowledgeSources,
  providers,
} from "../db/schema";
import { changeConfiguration } from "../core/config-events";
import { getAppSettings } from "../core/settings";
import type { Actor } from "../auth/principal";
import type { AppEnv } from "../http/env";
import { AppError, conflict, notFound, validationError } from "../http/errors";
import { idParam, jsonBody, requireUser } from "../http/middleware";
import { loadAgentRuntimes, runtimeFromInput } from "../agent/runtime";
import { runPipeline, type AgentRuntime, type PipelineInput, type PipelineResult } from "../agent/pipeline";
import { linkedPages, pageOf, replyFor } from "../agent/reply";
import { runThreadCheck } from "../agent/thread-check";
import { draftText } from "../agent/issue-drafts";
import { emptyResult } from "../agent/results";
import { agentRepositories } from "../agent/repositories";
import { repositoryStatus } from "../github/snapshot";
import { channelNames } from "../slack/web";
import { isoRequired, iso } from "./util";

type Row = typeof agents.$inferSelect;

async function toAgents(db: DbOrTx, rows: Row[]): Promise<Agent[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [channels, links] = await Promise.all([
    db
      .select()
      .from(agentChannels)
      .where(inArray(agentChannels.agentId, ids))
      .orderBy(asc(agentChannels.channelId)),
    db
      .select()
      .from(agentKnowledgeSources)
      .where(inArray(agentKnowledgeSources.agentId, ids))
      .orderBy(asc(agentKnowledgeSources.position)),
  ]);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    role: row.role as AgentRole,
    instructions: row.instructions,
    providerId: row.providerId,
    model: row.model,
    fallbackProviderId: row.fallbackProviderId,
    fallbackModel: row.fallbackModel,
    replyMode: row.replyMode as ReplyMode,
    followUpsInThreads: row.followUpsInThreads,
    noAnswerMode: row.noAnswerMode as NoAnswerMode,
    escalationMessage: row.escalationMessage,
    headlineThreads: row.headlineThreads,
    headlineMessage: row.headlineMessage,
    displayName: row.displayName,
    iconUrl: row.iconUrl,
    readImages: row.readImages,
    testSchedule: row.testSchedule as Agent["testSchedule"],
    channels: channels
      .filter((channel) => channel.agentId === row.id)
      .map((channel) => ({ id: channel.channelId, name: channel.channelName })),
    knowledgeSourceIds: links.filter((link) => link.agentId === row.id).map((link) => link.knowledgeSourceId),
    githubRepository: row.githubRepository,
    contextFiles: row.contextFiles,
    additionalRepositories: row.additionalRepositories,
    watchThreads: row.watchThreads,
    version: row.version,
    createdAt: isoRequired(row.createdAt),
    updatedAt: isoRequired(row.updatedAt),
  }));
}

export async function loadAgent(db: DbOrTx, id: string): Promise<Agent> {
  const rows = await db.select().from(agents).where(eq(agents.id, id));
  const [agent] = await toAgents(db, rows);
  if (!agent) throw notFound("Agent not found");
  return agent;
}

/** Checks references and that no other agent uses the channels. */
async function checkReferences(tx: Tx, input: AgentInput, agentId: string | null) {
  const providerIds = [input.providerId, input.fallbackProviderId].filter(
    (value): value is string => !!value,
  );
  if (providerIds.length > 0) {
    const found = await tx
      .select({ id: providers.id })
      .from(providers)
      .where(inArray(providers.id, providerIds));
    const known = new Set(found.map((row) => row.id));
    if (input.providerId && !known.has(input.providerId))
      throw validationError({ providerId: "This provider no longer exists" });
    if (input.fallbackProviderId && !known.has(input.fallbackProviderId))
      throw validationError({ fallbackProviderId: "This provider no longer exists" });
  }
  if (input.knowledgeSourceIds.length > 0) {
    const found = await tx
      .select({ id: knowledgeSources.id })
      .from(knowledgeSources)
      .where(inArray(knowledgeSources.id, input.knowledgeSourceIds));
    if (found.length !== new Set(input.knowledgeSourceIds).size)
      throw validationError({ knowledgeSourceIds: "A knowledge source no longer exists" });
  }
  if (input.channels.length > 0) {
    const taken = await tx
      .select({ channelId: agentChannels.channelId, agentName: agents.name })
      .from(agentChannels)
      .innerJoin(agents, eq(agents.id, agentChannels.agentId))
      .where(
        agentId
          ? and(inArray(agentChannels.channelId, input.channels), ne(agentChannels.agentId, agentId))
          : inArray(agentChannels.channelId, input.channels),
      )
      .limit(1);
    if (taken[0]) {
      throw validationError({
        channels: `The agent "${taken[0].agentName}" already uses channel ${taken[0].channelId}`,
      });
    }
  }
}

/**
 * Display names of the channels: the stored ones, the others from Slack.
 * Runs before the transaction, so that a slow Slack does not hold it open.
 */
async function lookUpChannelNames(db: DbOrTx, channels: string[]): Promise<Map<string, string>> {
  if (channels.length === 0) return new Map();
  const stored = await db
    .select({ channelId: agentChannels.channelId, channelName: agentChannels.channelName })
    .from(agentChannels)
    .where(inArray(agentChannels.channelId, channels));
  const names = new Map<string, string>();
  for (const row of stored) if (row.channelName) names.set(row.channelId, row.channelName);
  const missing = channels.filter((id) => !names.has(id));
  if (missing.length > 0) for (const [id, name] of await channelNames(missing)) names.set(id, name);
  return names;
}

async function writeLinks(tx: Tx, agentId: string, input: AgentInput, names: Map<string, string>) {
  await tx.delete(agentChannels).where(eq(agentChannels.agentId, agentId));
  if (input.channels.length > 0) {
    await tx.insert(agentChannels).values(
      input.channels.map((channelId) => ({
        channelId,
        agentId,
        channelName: names.get(channelId) ?? null,
      })),
    );
  }
  await tx.delete(agentKnowledgeSources).where(eq(agentKnowledgeSources.agentId, agentId));
  if (input.knowledgeSourceIds.length > 0) {
    await tx.insert(agentKnowledgeSources).values(
      input.knowledgeSourceIds.map((knowledgeSourceId, position) => ({
        agentId,
        knowledgeSourceId,
        position,
      })),
    );
  }
}

function columns(input: AgentInput) {
  const productOwner = input.role === "product_owner";
  return {
    name: input.name,
    enabled: input.enabled,
    role: input.role,
    instructions: input.instructions,
    providerId: input.providerId,
    model: input.model,
    fallbackProviderId: input.fallbackProviderId,
    fallbackModel: input.fallbackProviderId ? input.fallbackModel : null,
    replyMode: input.replyMode,
    followUpsInThreads: input.followUpsInThreads,
    noAnswerMode: input.noAnswerMode,
    escalationMessage: input.escalationMessage,
    headlineThreads: input.headlineThreads,
    headlineMessage: input.headlineMessage,
    displayName: input.displayName,
    iconUrl: input.iconUrl,
    readImages: input.readImages,
    // A support agent keeps no repository; its context files keep their value for a later switch.
    githubRepository: productOwner ? input.githubRepository : null,
    contextFiles: input.contextFiles,
    additionalRepositories: productOwner ? input.additionalRepositories : [],
    watchThreads: input.watchThreads,
  };
}

// ---------------------------------------------------------------------------
// Service: the agent page's routes and `cli settings … agents` call these.
// ---------------------------------------------------------------------------

export async function listAgents(): Promise<Agent[]> {
  const db = getDb();
  const rows = await db.select().from(agents).orderBy(asc(agents.name));
  return toAgents(db, rows);
}

export async function createAgent(actor: Actor, input: AgentInput): Promise<Agent> {
  const db = getDb();
  const names = await lookUpChannelNames(db, input.channels);
  const id = await changeConfiguration(actor, async (tx) => {
    await checkReferences(tx, input, null);
    const [created] = await tx.insert(agents).values(columns(input)).returning({ id: agents.id });
    await writeLinks(tx, created!.id, input, names);
    return {
      value: created!.id,
      entry: {
        action: "agent.created",
        entityType: "agent",
        entityId: created!.id,
        summary: `Created agent "${input.name}"`,
      },
    };
  });
  return loadAgent(db, id);
}

/** Saves the agent page; `input.version` must be the version it was read at. */
export async function updateAgent(actor: Actor, id: string, input: AgentUpdate): Promise<Agent> {
  const db = getDb();
  const names = await lookUpChannelNames(db, input.channels);
  await changeConfiguration(actor, async (tx) => {
    // The row lock makes simultaneous saves of the same version wait here and
    // then see the new version, so only the first one goes through.
    const [current] = await tx
      .select({ version: agents.version })
      .from(agents)
      .where(eq(agents.id, id))
      .for("update");
    if (!current) throw notFound("Agent not found");
    if (current.version !== input.version) {
      throw conflict("Someone else changed this agent. Reload to see the changes.", "version_conflict");
    }
    await checkReferences(tx, input, id);
    await tx
      .update(agents)
      .set({ ...columns(input), version: current.version + 1, updatedAt: new Date() })
      .where(eq(agents.id, id));
    await writeLinks(tx, id, input, names);
    return {
      value: undefined,
      entry: {
        action: "agent.updated",
        entityType: "agent",
        entityId: id,
        summary: `Changed agent "${input.name}"`,
      },
    };
  });
  return loadAgent(db, id);
}

export async function deleteAgent(actor: Actor, id: string): Promise<void> {
  await changeConfiguration(actor, async (tx) => {
    const [current] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, id));
    if (!current) throw notFound("Agent not found");
    await tx.delete(agents).where(eq(agents.id, id));
    return {
      value: undefined,
      entry: {
        action: "agent.deleted",
        entityType: "agent",
        entityId: id,
        summary: `Deleted agent "${current.name}"`,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Test console and saved tests
// ---------------------------------------------------------------------------

async function runtimeFor(
  db: DbOrTx,
  id: string | null,
  draft: AgentInput | undefined,
): Promise<AgentRuntime> {
  if (draft) return runtimeFromInput(db, id, draft);
  if (!id) throw validationError({ draft: "Send the agent to test" });
  const [runtime] = await loadAgentRuntimes(db, id);
  if (!runtime) throw notFound("Agent not found");
  return runtime;
}

function requireModel(runtime: AgentRuntime) {
  if (!runtime.main && !runtime.fallback) {
    throw new AppError(409, "no_model", "Choose a provider and a model for this agent first");
  }
}

/**
 * Runs a message as the bot would in Slack. A Product Owner answers (or
 * drafts an issue) when mentioned; an unmentioned message is read like a
 * thread that went quiet (the gate and the note), and stays unread when the
 * agent does not watch threads or already spoke in the thread.
 */
export async function simulate(input: PipelineInput): Promise<PipelineResult> {
  const { agent } = input;
  if (agent.role !== "product_owner" || input.mentioned) return runPipeline(input);
  const silent = (reason: string) => ({ ...emptyResult(), outcome: "silent" as const, reason });
  if (!agent.watchThreads) return silent("The agent does not watch threads: it reads only mentions");
  if (input.thread.some((message) => message.role === "agent"))
    return silent("The agent already spoke in this thread");
  return runThreadCheck({
    agent,
    messages: [...input.thread, { text: input.question }].map((message) => ({
      author: "person",
      text: message.text,
    })),
  });
}

/** What the agent would post, as text: the reply, or an issue draft with its sentence. */
export function postedText(result: PipelineResult, runtime: AgentRuntime, errorMessage: string | null) {
  const reply = replyFor(result, runtime, errorMessage);
  if (result.outcome === "drafted" && result.issue) return draftText(reply?.text ?? null, result.issue);
  return reply?.text ?? null;
}

async function preview(db: DbOrTx, id: string | null, body: unknown): Promise<PreviewResult> {
  const input = previewInputSchema.parse(body);
  const runtime = await runtimeFor(db, id, input.draft);
  requireModel(runtime);
  const result = await simulate({
    agent: runtime,
    question: input.question,
    thread: input.thread,
    images: input.images,
    mentioned: input.mentioned,
  });
  // Settings only matter for an error, as before; a successful preview needs no further read.
  const errorMessage = result.outcome === "error" ? (await getAppSettings(db)).errorMessage : null;
  const slackText = postedText(result, runtime, errorMessage);
  return {
    outcome: result.outcome,
    reason: result.reason,
    searchQueries: result.searchQueries,
    sources: result.sources,
    citedRefs: result.citedRefs,
    slackText,
    provider: result.provider,
    model: result.model,
    usedFallback: result.usedFallback,
    error: result.error,
    timings: result.timings,
    usage: result.usage,
  };
}

function toTest(row: typeof agentTests.$inferSelect): AgentTest {
  return {
    id: row.id,
    agentId: row.agentId,
    question: row.question,
    expectation: row.expectation as AgentTest["expectation"],
    expectedUrl: row.expectedUrl,
    mustSay: row.mustSay,
    evidence: row.evidence,
    headline: row.headline,
    mentioned: row.mentioned,
    lastRunAt: iso(row.lastRunAt),
    lastPassed: row.lastPassed,
    lastOutcome: row.lastOutcome as Outcome | null,
    lastAnswer: row.lastAnswer,
    lastFailure: row.lastFailure,
    createdAt: isoRequired(row.createdAt),
  };
}

/** The same page: passages often link a section of it (`page#section`). */
const samePage = (a: string, b: string) => pageOf(a) === pageOf(b);

/** The pages an answer shows: its cited passages' and those it links in its text. */
function shownPages(
  result: Pick<PipelineResult, "sources" | "citedRefs">,
  slackText: string | null,
): Set<string> {
  const pages = linkedPages(slackText ?? "");
  for (const source of result.sources) {
    if (source.url && result.citedRefs.includes(source.ref)) pages.add(pageOf(source.url));
  }
  return pages;
}

/**
 * Text as a check compares it: a link as its visible text (Slack's or
 * Markdown's), without formatting marks and Slack's escapes, lower case,
 * single spaces.
 */
export function comparable(text: string): string {
  return text
    .replace(/<((?:https?|mailto):[^|>\s]+)\|([^>]*)>/gi, "$2")
    .replace(/<((?:https?|mailto):[^|>\s]+)>/gi, "$1")
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The phrases an answer does not say. */
export function unsaid(mustSay: string[], text: string | null): string[] {
  const said = comparable(text ?? "");
  return mustSay.filter((phrase) => !said.includes(comparable(phrase)));
}

/** Whether a run meets the test's expectation, and why not. */
export function judge(
  test: { expectation: string; expectedUrl: string | null; mustSay?: string[] },
  result: Pick<PipelineResult, "outcome" | "reason" | "error" | "sources" | "citedRefs" | "answer"> & {
    /** What the agent would post, or null. */
    slackText: string | null;
  },
): { passed: boolean; failure: string | null } {
  if (result.outcome === "error") return { passed: false, failure: `Error: ${result.error ?? "unknown"}` };
  const posted: Partial<Record<PipelineResult["outcome"], string>> = {
    answered: "The agent answered",
    headline: "The agent posted its headline message",
    note: "The agent posted a note",
    drafted: "The agent drafted an issue",
  };
  if (test.expectation === "silent") {
    if (result.slackText === null) return { passed: true, failure: null };
    return { passed: false, failure: posted[result.outcome] ?? "The agent posted its no-answer message" };
  }
  if (test.expectation === "handoff") {
    if (result.outcome === "no_answer" || result.outcome === "silent") return { passed: true, failure: null };
    return {
      passed: false,
      failure:
        result.outcome === "headline"
          ? "The agent took the message for a headline and waits for the request"
          : (posted[result.outcome] ?? "The agent answered"),
    };
  }
  if (test.expectation === "note" || test.expectation === "draft") {
    const wanted = test.expectation === "note" ? "note" : "drafted";
    if (result.outcome === wanted) return { passed: true, failure: null };
    if (result.outcome === "silent")
      return { passed: false, failure: `The agent stayed silent: ${result.reason ?? "no reason given"}` };
    if (result.outcome === "no_answer") return { passed: false, failure: "The agent found no answer" };
    return { passed: false, failure: posted[result.outcome] ?? "The agent did something else" };
  }
  if (result.outcome === "drafted") return { passed: false, failure: "The agent drafted an issue instead" };
  if (test.expectation === "headline") {
    if (result.outcome === "headline") return { passed: true, failure: null };
    return {
      passed: false,
      failure: `The agent didn't take the message for a headline: ${result.reason ?? "no reason given"}`,
    };
  }
  if (result.outcome === "silent")
    return { passed: false, failure: `The agent stayed silent: ${result.reason ?? "no reason given"}` };
  if (result.outcome === "headline")
    return { passed: false, failure: "The agent took the message for a headline and waits for the request" };
  if (result.outcome === "no_answer") return { passed: false, failure: "The agent found no answer" };
  // Only an answer passes (not a note).
  if (result.outcome !== "answered")
    return { passed: false, failure: `${posted[result.outcome] ?? "The agent did something else"} instead` };
  // The expected page or the phrases: either shows the answer has the facts.
  // Phrases count in the answer itself, not in the cited sources' titles below it.
  const mustSay = test.mustSay ?? [];
  const cited = test.expectedUrl ? shownPages(result, result.slackText).has(pageOf(test.expectedUrl)) : false;
  const missing = unsaid(mustSay, result.answer);
  if (cited || (mustSay.length > 0 && missing.length === 0)) return { passed: true, failure: null };
  const notSaid = missing.map((phrase) => `"${phrase}"`).join(", ");
  if (test.expectedUrl && mustSay.length > 0) {
    return { passed: false, failure: `The answer did not cite ${test.expectedUrl} or say ${notSaid}` };
  }
  if (test.expectedUrl) return { passed: false, failure: `The answer did not cite ${test.expectedUrl}` };
  if (mustSay.length > 0) return { passed: false, failure: `The answer did not say ${notSaid}` };
  return { passed: true, failure: null };
}

/** One run of a test: what the agent did, the verdict, and where the expected page was. */
export type CaseRun = {
  result: PipelineResult;
  /** What the agent would post, or null (also for an error). */
  slackText: string | null;
  /** The pages the answer cites or links. */
  shownPages: string[];
  passed: boolean;
  failure: string | null;
  /**
   * With an expected URL: whether that page was among the passages the model
   * got (null when no search ran), and whether the answer cited or linked it.
   */
  expectedPageFound: boolean | null;
  expectedPageCited: boolean | null;
  /**
   * With evidence: whether a passage the model got contains it (null when no
   * search ran). Apart from the model's answer, it shows what the search gave.
   */
  evidenceFound: boolean | null;
};

/**
 * Runs a test as the bot would see its message: on its own, or as the
 * poster's reply under their headline. A Product Owner's test without a
 * mention is read like a thread that went quiet (`simulate`).
 */
export async function runCase(
  runtime: AgentRuntime,
  test: Pick<TestCase, "question" | "expectation" | "headline"> & {
    expectedUrl?: string | null;
    mustSay?: string[];
    evidence?: string | null;
    mentioned?: boolean;
  },
): Promise<CaseRun> {
  const result = await simulate({
    agent: runtime,
    question: test.question,
    thread: test.headline ? [{ role: "person", text: test.headline }] : [],
    images: [],
    mentioned: test.mentioned ?? false,
    // As in Slack: a mention under a headline is a message of its own.
    ...(test.headline ? { inThread: true, underHeadline: !test.mentioned } : {}),
  });
  // Tests keep errors without text, unlike the test console.
  const slackText = postedText(result, runtime, null);
  const expectedUrl = test.expectedUrl ?? null;
  const evidence = test.evidence ? comparable(test.evidence) : null;
  const verdict = judge(
    { expectation: test.expectation, expectedUrl, mustSay: test.mustSay ?? [] },
    { ...result, slackText },
  );
  return {
    result,
    slackText,
    shownPages: [...shownPages(result, slackText)],
    ...verdict,
    expectedPageFound:
      expectedUrl && result.sourcesFound !== null
        ? result.sources.some((source) => source.url !== null && samePage(source.url, expectedUrl))
        : null,
    expectedPageCited: expectedUrl ? shownPages(result, slackText).has(pageOf(expectedUrl)) : null,
    evidenceFound:
      evidence && result.sourcesFound !== null
        ? result.sources.some((source) => comparable(source.text).includes(evidence))
        : null,
  };
}

/** `run` for each item, `limit` at a time; the results keep the items' order. */
export async function inParallel<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

type TestRow = typeof agentTests.$inferSelect;

/** A saved test as `runCase` takes it. */
export function caseOf(row: TestRow) {
  return {
    question: row.question,
    expectation: row.expectation as TestCase["expectation"],
    expectedUrl: row.expectedUrl,
    mustSay: row.mustSay,
    evidence: row.evidence,
    headline: row.headline,
    mentioned: row.mentioned,
  };
}

/**
 * The fields that decide a test's verdict: with one of them changed it is
 * another test, to which the old one's results do not belong. The evidence
 * does not count: it only shows what the search gave.
 */
const DECIDES_VERDICT = {
  question: true,
  expectation: true,
  expectedUrl: true,
  mustSay: true,
  evidence: false,
  headline: true,
  mentioned: true,
} satisfies Record<keyof AgentTestInput, boolean>;
const DECIDING = (Object.keys(DECIDES_VERDICT) as (keyof AgentTestInput)[]).filter(
  (field) => DECIDES_VERDICT[field],
);

/** Whether two states of a saved test are the same test, so that their verdicts compare. */
export const sameTest = (a: AgentTestInput, b: AgentTestInput) =>
  DECIDING.every((field) => JSON.stringify(a[field]) === JSON.stringify(b[field]));

/**
 * Stores a run as the test's last result, only while the test is as it was
 * run: a run of all tests takes minutes, and a test edited meanwhile must not
 * get the old question's result. Returns the test (as it was run, when it was
 * edited or deleted).
 */
export async function saveTestResult(db: DbOrTx, row: TestRow, run: CaseRun): Promise<AgentTest> {
  const [updated] = await db
    .update(agentTests)
    .set({
      lastRunAt: new Date(),
      lastPassed: run.passed,
      lastOutcome: run.result.outcome,
      lastAnswer: run.slackText,
      lastFailure: run.failure,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentTests.id, row.id),
        ...DECIDING.map((field) =>
          row[field] === null ? isNull(agentTests[field]) : eq(agentTests[field] as AnyPgColumn, row[field]),
        ),
      ),
    )
    .returning();
  return toTest(updated ?? row);
}

/** Runs a saved test and stores the result as its last one. */
export async function runTest(
  db: DbOrTx,
  runtime: AgentRuntime,
  row: TestRow,
): Promise<{ test: AgentTest; run: CaseRun }> {
  const run = await runCase(runtime, caseOf(row));
  return { test: await saveTestResult(db, row, run), run };
}

/** A saved test's columns; the URL, the phrases and the evidence only count for "answer". */
export function testColumns(input: AgentTestInput) {
  const answer = input.expectation === "answer";
  return {
    question: input.question,
    expectation: input.expectation,
    expectedUrl: answer ? input.expectedUrl : null,
    mustSay: answer ? input.mustSay : [],
    evidence: answer ? input.evidence : null,
    headline: input.headline,
    mentioned: input.mentioned,
  };
}

export async function addTest(db: DbOrTx, agentId: string, input: AgentTestInput): Promise<AgentTest> {
  const [row] = await db
    .insert(agentTests)
    .values({ agentId, ...testColumns(input) })
    .returning();
  return toTest(row!);
}

/** Saves an edited test, which loses its last result: that was the old test's. */
export async function editTest(
  db: DbOrTx,
  agentId: string,
  testId: string,
  input: AgentTestInput,
): Promise<AgentTest> {
  const [row] = await db
    .update(agentTests)
    .set({
      ...testColumns(input),
      lastRunAt: null,
      lastPassed: null,
      lastOutcome: null,
      lastAnswer: null,
      lastFailure: null,
      updatedAt: new Date(),
    })
    .where(and(eq(agentTests.id, testId), eq(agentTests.agentId, agentId)))
    .returning();
  if (!row) throw notFound("Test not found");
  return toTest(row);
}

async function loadTest(db: DbOrTx, agentId: string, testId: string) {
  const [row] = await db
    .select()
    .from(agentTests)
    .where(and(eq(agentTests.id, testId), eq(agentTests.agentId, agentId)));
  if (!row) throw notFound("Test not found");
  return row;
}

// ---------------------------------------------------------------------------
// Routes (editors and admins)
// ---------------------------------------------------------------------------

const router = new Hono<AppEnv>();

router.get("/agents", async (c) => {
  requireUser(c);
  return c.json({ items: await listAgents() });
});

router.post("/agents", async (c) => {
  const actor = requireUser(c);
  const input = await jsonBody(c, agentInputSchema);
  return c.json(await createAgent(actor, input), 201);
});

router.post("/agents/preview", async (c) => {
  requireUser(c);
  return c.json(await preview(getDb(), null, await c.req.json().catch(() => ({}))));
});

router.get("/agents/:id", async (c) => {
  requireUser(c);
  return c.json(await loadAgent(getDb(), idParam(c)));
});

router.put("/agents/:id", async (c) => {
  const actor = requireUser(c);
  const id = idParam(c);
  const input = await jsonBody(c, agentUpdateSchema);
  return c.json(await updateAgent(actor, id, input));
});

router.delete("/agents/:id", async (c) => {
  const actor = requireUser(c);
  await deleteAgent(actor, idParam(c));
  return c.json({ ok: true });
});

/**
 * A Product Owner's repositories as this process reads them, the product
 * repository first: each snapshot's commit, time and files, which context
 * files it holds, or why it could not be read. Checks for a newer commit at
 * most every 10 minutes.
 */
router.get("/agents/:id/repositories", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const db = getDb();
  await loadAgent(db, id);
  const [runtime] = await loadAgentRuntimes(db, id);
  if (!runtime?.repository) throw new AppError(409, "no_repository", "This agent has no repository");
  const items = await Promise.all(
    agentRepositories(runtime).map((repository) => repositoryStatus(repository)),
  );
  return c.json({ items } satisfies RepositoryStatusList);
});

router.post("/agents/:id/preview", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const db = getDb();
  await loadAgent(db, id);
  return c.json(await preview(db, id, await c.req.json().catch(() => ({}))));
});

router.get("/agents/:id/tests", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const rows = await getDb()
    .select()
    .from(agentTests)
    .where(eq(agentTests.agentId, id))
    .orderBy(asc(agentTests.createdAt));
  return c.json({ items: rows.map(toTest) });
});

router.post("/agents/:id/tests", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const input = await jsonBody(c, agentTestInputSchema);
  const db = getDb();
  await loadAgent(db, id);
  return c.json(await addTest(db, id, input), 201);
});

router.put("/agents/:id/tests/:testId", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const testId = idParam(c, "testId");
  const input = await jsonBody(c, agentTestInputSchema);
  return c.json(await editTest(getDb(), id, testId, input));
});

router.delete("/agents/:id/tests/:testId", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const testId = idParam(c, "testId");
  const db = getDb();
  await loadTest(db, id, testId);
  await db.delete(agentTests).where(eq(agentTests.id, testId));
  return c.json({ ok: true });
});

/** Runs one saved test against the saved agent (the web app runs them one by one to show progress). */
router.post("/agents/:id/tests/:testId/run", async (c) => {
  requireUser(c);
  const id = idParam(c);
  const testId = idParam(c, "testId");
  const db = getDb();
  const row = await loadTest(db, id, testId);
  const runtime = await runtimeFor(db, id, undefined);
  requireModel(runtime);
  return c.json((await runTest(db, runtime, row)).test);
});

/** The saved agent, ready to run tests. */
export async function testRuntime(db: DbOrTx, id: string): Promise<AgentRuntime> {
  const runtime = await runtimeFor(db, id, undefined);
  requireModel(runtime);
  return runtime;
}

export default router;

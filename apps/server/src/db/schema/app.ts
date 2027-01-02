import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  DEFAULT_CONTEXT_FILES,
  DEFAULT_HEADLINE_MESSAGE,
  type AdditionalRepository,
  type TestRunItem,
} from "@crew/shared/api/agents";
import type { SearchApiConfig } from "@crew/shared/api/knowledge";
import { users } from "./auth";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

/** A model provider with its (encrypted) API key. */
export const providers = pgTable("providers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  /** ProviderKind */
  kind: text("kind").notNull(),
  baseUrl: text("base_url"),
  apiKeyEncrypted: text("api_key_encrypted"),
  apiKeyHint: text("api_key_hint"),
  ...timestamps,
});

/** Where agents search for answers; the secret is a bearer token or OAuth client secret. */
export const knowledgeSources = pgTable("knowledge_sources", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  description: text("description"),
  kind: text("kind").notNull(),
  config: jsonb("config").$type<SearchApiConfig>().notNull(),
  secretEncrypted: text("secret_encrypted"),
  ...timestamps,
});

export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  /** AgentRole */
  role: text("role").notNull().default("support"),
  instructions: text("instructions").notNull().default(""),
  providerId: uuid("provider_id").references(() => providers.id, { onDelete: "restrict" }),
  model: text("model").notNull().default(""),
  fallbackProviderId: uuid("fallback_provider_id").references(() => providers.id, {
    onDelete: "restrict",
  }),
  fallbackModel: text("fallback_model"),
  /** ReplyMode */
  replyMode: text("reply_mode").notNull().default("questions"),
  followUpsInThreads: boolean("follow_ups_in_threads").notNull().default(false),
  /** NoAnswerMode */
  noAnswerMode: text("no_answer_mode").notNull().default("escalate"),
  escalationMessage: text("escalation_message").notNull().default(""),
  headlineThreads: boolean("headline_threads").notNull().default(false),
  headlineMessage: text("headline_message").notNull().default(DEFAULT_HEADLINE_MESSAGE),
  displayName: text("display_name"),
  iconUrl: text("icon_url"),
  readImages: boolean("read_images").notNull().default(true),
  /** TestSchedule: how often the bot runs the saved tests by itself. */
  testSchedule: text("test_schedule").notNull().default("off"),
  /** Product Owner: the product's repository, `owner/name`. */
  githubRepository: text("github_repository"),
  /** Product Owner: files and folders of the repository that go into every prompt. */
  contextFiles: text("context_files").array().notNull().default(DEFAULT_CONTEXT_FILES),
  /** Product Owner: more repositories it reads, each with its own context files. */
  additionalRepositories: jsonb("additional_repositories")
    .$type<AdditionalRepository[]>()
    .notNull()
    .default([]),
  /** Product Owner: read threads that went quiet and post a note when it adds something. */
  watchThreads: boolean("watch_threads").notNull().default(true),
  version: integer("version").notNull().default(1),
  ...timestamps,
});

/** Each Slack channel belongs to at most one agent. */
export const agentChannels = pgTable(
  "agent_channels",
  {
    channelId: text("channel_id").primaryKey(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    channelName: text("channel_name"),
  },
  (table) => [index("idx_agent_channels_agent").on(table.agentId)],
);

export const agentKnowledgeSources = pgTable(
  "agent_knowledge_sources",
  {
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    knowledgeSourceId: uuid("knowledge_source_id")
      .notNull()
      .references(() => knowledgeSources.id, { onDelete: "restrict" }),
    position: integer("position").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.agentId, table.knowledgeSourceId] }),
    index("idx_agent_knowledge_sources_source").on(table.knowledgeSourceId),
  ],
);

/** Saved test questions of an agent and their last result. */
export const agentTests = pgTable(
  "agent_tests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    question: text("question").notNull(),
    /** TestExpectation */
    expectation: text("expectation").notNull(),
    expectedUrl: text("expected_url"),
    /** Phrases the answer must say; with an expected URL, either is enough. */
    mustSay: text("must_say")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** A sentence of the knowledge that answers the question: runs count whether the model got it. */
    evidence: text("evidence"),
    /** A topic-only message by the same person: the question is their reply under it. */
    headline: text("headline"),
    /** The question mentions the bot. */
    mentioned: boolean("mentioned").notNull().default(false),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastPassed: boolean("last_passed"),
    lastOutcome: text("last_outcome"),
    lastAnswer: text("last_answer"),
    lastFailure: text("last_failure"),
    ...timestamps,
  },
  (table) => [index("idx_agent_tests_agent").on(table.agentId)],
);

/** A stored verdict: runs from before must-say phrases and evidence lack them. */
export type StoredTestRunItem = Omit<TestRunItem, "mustSay" | "evidence" | "evidenceFound"> &
  Partial<Pick<TestRunItem, "mustSay" | "evidence" | "evidenceFound">>;

/**
 * One run of all saved tests of an agent: the counts while it runs, each
 * test's verdict when it is done. Kept to compare runs over time.
 */
export const testRuns = pgTable(
  "test_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    /** TestRunTrigger */
    trigger: text("trigger").notNull(),
    /** TestRunStatus */
    status: text("status").notNull().default("running"),
    error: text("error"),
    /** Provider and model the tests ran with. */
    model: text("model"),
    total: integer("total").notNull(),
    done: integer("done").notNull().default(0),
    passed: integer("passed").notNull().default(0),
    expectedTotal: integer("expected_total").notNull().default(0),
    expectedSearched: integer("expected_searched").notNull().default(0),
    expectedFound: integer("expected_found").notNull().default(0),
    expectedCited: integer("expected_cited").notNull().default(0),
    evidenceTotal: integer("evidence_total").notNull().default(0),
    evidenceSearched: integer("evidence_searched").notNull().default(0),
    evidenceFound: integer("evidence_found").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    results: jsonb("results").$type<StoredTestRunItem[]>().notNull().default([]),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    /** Changes with every finished test while running: a run that stops changing was interrupted. */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_test_runs_agent").on(table.agentId, table.startedAt),
    // One run per agent at a time.
    uniqueIndex("uq_test_runs_running")
      .on(table.agentId)
      .where(sql`${table.status} = 'running'`),
  ],
);

/**
 * One Slack message an agent handled. Only messages the agent considered are
 * recorded (not every channel message). The texts are removed after the
 * retention period; outcome, timings and token counts stay.
 */
export const exchanges = pgTable(
  "exchanges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    agentName: text("agent_name"),
    channelId: text("channel_id").notNull(),
    channelName: text("channel_name"),
    slackUserId: text("slack_user_id"),
    messageTs: text("message_ts").notNull(),
    threadTs: text("thread_ts"),
    /** ts of the bot's reply, to match feedback reactions. */
    answerTs: text("answer_ts"),
    question: text("question"),
    answer: text("answer"),
    /** Outcome */
    outcome: text("outcome").notNull().default("pending"),
    reason: text("reason"),
    searchQueries: jsonb("search_queries").$type<string[]>().notNull().default([]),
    sources: jsonb("sources").$type<{ title: string; url: string | null }[]>().notNull().default([]),
    /** Passages the search found (`sources` holds the cited ones); null when the agent didn't search. */
    sourcesFound: integer("sources_found"),
    provider: text("provider"),
    model: text("model"),
    usedFallback: boolean("used_fallback").notNull().default(false),
    error: text("error"),
    feedback: integer("feedback").notNull().default(0),
    latencyMs: integer("latency_ms"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    textRemovedAt: timestamp("text_removed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("uq_exchanges_message").on(table.channelId, table.messageTs),
    index("idx_exchanges_created").on(table.createdAt),
    index("idx_exchanges_agent").on(table.agentId, table.createdAt),
    index("idx_exchanges_thread").on(table.channelId, table.threadTs),
    index("idx_exchanges_answer").on(table.channelId, table.answerTs),
    index("idx_exchanges_outcome").on(table.outcome, table.createdAt),
    // Most exchanges have no feedback, and the list only filters for those that do.
    index("idx_exchanges_feedback")
      .on(table.feedback, table.createdAt)
      .where(sql`${table.feedback} <> 0`),
    // The hourly cleanup: only the exchanges that still have their texts.
    index("idx_exchanges_texts")
      .on(table.createdAt)
      .where(sql`${table.textRemovedAt} is null`),
  ],
);

/**
 * A thread in a Product Owner's channel that people wrote in: ids and times,
 * no texts. The bot checks it once it has been quiet for a while
 * (`bot/thread-watch.ts`).
 */
export const threadWatches = pgTable(
  "thread_watches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    /** The thread's first message; a top-level message without replies is a thread of its own. */
    threadTs: text("thread_ts").notNull(),
    /** The newest message by a person. */
    lastMessageTs: text("last_message_ts").notNull(),
    /** When that message was posted. */
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull(),
    /** The newest message the agent already checked the thread at. */
    checkedTs: text("checked_ts"),
    /** When the agent posted its note in the thread (at most one). */
    notedAt: timestamp("noted_at", { withTimezone: true }),
    /** When a bot process took the check on; older than 15 minutes counts as abandoned. */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("uq_thread_watches_thread").on(table.agentId, table.channelId, table.threadTs),
    index("idx_thread_watches_activity").on(table.lastActivityAt),
  ],
);

/**
 * A GitHub issue a Product Owner drafted on request, posted in Slack with a
 * "Create issue" button. Title and body are removed after the retention period.
 */
export const issueDrafts = pgTable(
  "issue_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    channelId: text("channel_id").notNull(),
    threadTs: text("thread_ts").notNull(),
    /** The bot's message with the draft and its buttons; null until it is posted. */
    messageTs: text("message_ts"),
    /** Where the issue goes, `owner/name`. */
    repository: text("repository").notNull(),
    /** The Slack user who asked for the draft. */
    requestedBy: text("requested_by"),
    /** IssueKind (github/issues.ts) */
    kind: text("kind").notNull(),
    title: text("title"),
    body: text("body"),
    /** IssueDraftStatus (agent/issue-drafts.ts) */
    status: text("status").notNull().default("open"),
    issueNumber: integer("issue_number"),
    issueUrl: text("issue_url"),
    /** The Slack user who created or cancelled it. */
    actedBy: text("acted_by"),
    /** Why creating it failed (a GithubError code, or `interrupted` or `agent_changed`). */
    errorCode: text("error_code"),
    textRemovedAt: timestamp("text_removed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("idx_issue_drafts_created").on(table.createdAt),
    index("idx_issue_drafts_status").on(table.status),
  ],
);

/** Key-value settings: `app` (AppSettings), `slack` (tokens and workspace details) and `github` (the GitHub App). */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** What the bot process last reported (one row per running bot process). */
export const botStatus = pgTable("bot_status", {
  instanceId: text("instance_id").primaryKey(),
  /** BotState */
  state: text("state").notNull(),
  version: text("version"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  connectedSince: timestamp("connected_since", { withTimezone: true }),
  lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).notNull(),
  lastEventAt: timestamp("last_event_at", { withTimezone: true }),
});

/** Changes made in the admin interface. Never stores secrets. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorEmail: text("actor_email"),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    summary: text("summary").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_audit_log_created").on(table.createdAt)],
);

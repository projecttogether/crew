import { z } from "zod";
import { idSchema, nullableText } from "./common";

/**
 * - questions: answers top-level messages it can help with, without a mention.
 * - mentions: answers only when someone mentions the bot.
 */
export const REPLY_MODES = ["questions", "mentions"] as const;
export const replyModeSchema = z.enum(REPLY_MODES);
export type ReplyMode = z.infer<typeof replyModeSchema>;

/**
 * When the knowledge sources hold no answer:
 * - escalate: post the escalation message (e.g. who to ask instead).
 * - silent: say nothing; a person answers.
 */
export const NO_ANSWER_MODES = ["escalate", "silent"] as const;
export const noAnswerModeSchema = z.enum(NO_ANSWER_MODES);
export type NoAnswerMode = z.infer<typeof noAnswerModeSchema>;

/** A Slack channel ID: C… (public), G… (private, older) or D… is not allowed. */
export const slackChannelIdSchema = z
  .string()
  .trim()
  .regex(/^[CG][A-Z0-9]{6,20}$/, "Use a Slack channel ID, e.g. C01ABCDEF");

export const agentChannelSchema = z.object({
  id: slackChannelIdSchema,
  /** Cached channel name for display; null until known. */
  name: z.string().nullable(),
});

/**
 * What an agent is, built into the code: how it listens, its base prompts
 * and its tools.
 * - support: answers questions in its channels from its knowledge sources.
 * - product_owner: knows one product's GitHub repository (its docs, code and
 *   issues), answers when someone mentions it, drafts issues on request and
 *   adds a note to threads that went quiet when it has something to add.
 */
export const AGENT_ROLES = ["support", "product_owner"] as const;
export const agentRoleSchema = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof agentRoleSchema>;

/** A GitHub repository as `owner/name`. */
export const githubRepositorySchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/,
    "Use the repository as owner/name, e.g. example-org/example-app",
  );

/**
 * A file of the repository, relative to its root, e.g. `docs/VISION.md`; a
 * path ending in `/` means every text file in that folder.
 */
export const contextFileSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      path
        .split("/")
        .every((part, index, parts) => (part !== "" || index === parts.length - 1) && part !== ".."),
    "Use a path in the repository, e.g. docs/VISION.md or docs/",
  );

/** Files a new Product Owner agent always reads: the product vision and the repository's context. */
export const DEFAULT_CONTEXT_FILES = ["docs/VISION.md", "CONTEXT.md"];

/** Context files per repository, at most. */
export const MAX_CONTEXT_FILES = 20;
/** Repositories a Product Owner reads besides its product repository, at most. */
export const MAX_ADDITIONAL_REPOSITORIES = 5;

/**
 * Another repository a Product Owner reads, e.g. the product's content or
 * deployment repository: its files, issues, pull requests, releases,
 * workflow runs and deployments. Issue drafts still go to the product
 * repository.
 */
export const additionalRepositorySchema = z.object({
  repository: z.string(),
  contextFiles: z.array(z.string()),
});
export type AdditionalRepository = z.infer<typeof additionalRepositorySchema>;

export const additionalRepositoryInputSchema = z.object({
  repository: githubRepositorySchema,
  contextFiles: z.array(contextFileSchema).max(MAX_CONTEXT_FILES).default([]),
});

/** `owner/name` compared as GitHub does: without regard to case. */
export const sameRepository = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** How often the bot runs an agent's saved tests by itself. */
export const TEST_SCHEDULES = ["off", "weekly", "monthly"] as const;
export const testScheduleSchema = z.enum(TEST_SCHEDULES);
export type TestSchedule = z.infer<typeof testScheduleSchema>;

export const agentSchema = z.object({
  id: idSchema,
  name: z.string(),
  enabled: z.boolean(),
  role: agentRoleSchema,
  /** What the agent does, its tone and its limits. Becomes part of the system prompt. */
  instructions: z.string(),
  providerId: idSchema.nullable(),
  model: z.string(),
  /** Used when the main model fails or refuses. */
  fallbackProviderId: idSchema.nullable(),
  fallbackModel: z.string().nullable(),
  replyMode: replyModeSchema,
  /** Answer replies in threads it already answered, without a mention. */
  followUpsInThreads: z.boolean(),
  noAnswerMode: noAnswerModeSchema,
  /** Posted when no answer is found (noAnswerMode = escalate), e.g. "Please ask @it-team." */
  escalationMessage: z.string(),
  /**
   * When a top-level message only names a topic ("Question about the VPN"),
   * wait for the request in its thread: answer the poster's replies there.
   */
  headlineThreads: z.boolean(),
  /** Posted under such a headline (headlineThreads), e.g. to ask for whole requests; empty posts nothing. */
  headlineMessage: z.string(),
  /** Name and icon in Slack; null uses the Slack app's own. Needs the chat:write.customize scope. */
  displayName: z.string().nullable(),
  iconUrl: z.string().nullable(),
  /** Look at images (screenshots) attached to questions. Needs a model that reads images. */
  readImages: z.boolean(),
  /** How often the bot runs the saved tests by itself (set on the test tab). */
  testSchedule: testScheduleSchema,
  channels: z.array(agentChannelSchema),
  knowledgeSourceIds: z.array(idSchema),
  /** Product Owner: the product's repository, `owner/name`. */
  githubRepository: z.string().nullable(),
  /** Product Owner: files (or folders, ending in `/`) of the repository that go into every prompt. */
  contextFiles: z.array(z.string()),
  /** Product Owner: more repositories it reads, each with its own context files. */
  additionalRepositories: z.array(additionalRepositorySchema),
  /** Product Owner: read threads that went quiet and post a note when it adds something. */
  watchThreads: z.boolean(),
  /** Increases with every change; send it back with an update to detect conflicting edits. */
  version: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Agent = z.infer<typeof agentSchema>;

const modelName = z.string().trim().min(1).max(200);

export const agentInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean(),
    instructions: z.string().trim().max(20_000),
    providerId: idSchema.nullable(),
    model: z.string().trim().max(200),
    fallbackProviderId: idSchema.nullable(),
    fallbackModel: nullableText(200),
    replyMode: replyModeSchema,
    followUpsInThreads: z.boolean(),
    noAnswerMode: noAnswerModeSchema,
    escalationMessage: z.string().trim().max(1000),
    headlineThreads: z.boolean(),
    headlineMessage: z.string().trim().max(1000),
    displayName: nullableText(80),
    iconUrl: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? null : value),
      z
        .url({ protocol: /^https$/ })
        .max(500)
        .nullable(),
    ),
    readImages: z.boolean(),
    channels: z.array(slackChannelIdSchema).max(50),
    knowledgeSourceIds: z.array(idSchema).max(20),
    // Bodies from before roles keep working: they describe support agents.
    role: agentRoleSchema.default("support"),
    githubRepository: z
      .preprocess(
        (value) => (typeof value === "string" && value.trim() === "" ? null : value),
        githubRepositorySchema.nullable(),
      )
      .default(null),
    contextFiles: z.array(contextFileSchema).max(MAX_CONTEXT_FILES).default(DEFAULT_CONTEXT_FILES),
    additionalRepositories: z
      .array(additionalRepositoryInputSchema)
      .max(MAX_ADDITIONAL_REPOSITORIES)
      .default([]),
    watchThreads: z.boolean().default(true),
  })
  .superRefine((value, ctx) => {
    if (value.role === "product_owner" && !value.githubRepository) {
      ctx.addIssue({
        code: "custom",
        path: ["githubRepository"],
        message: "Enter the product's repository, e.g. example-org/example-app",
      });
    }
    if (value.role === "product_owner") {
      const seen = value.githubRepository ? [value.githubRepository] : [];
      value.additionalRepositories.forEach((entry, index) => {
        if (seen.some((repository) => sameRepository(repository, entry.repository))) {
          ctx.addIssue({
            code: "custom",
            path: ["additionalRepositories", index, "repository"],
            message: "This repository is listed twice",
          });
        }
        seen.push(entry.repository);
      });
    }
    if (value.enabled) {
      if (!value.providerId)
        ctx.addIssue({ code: "custom", path: ["providerId"], message: "Choose a provider" });
      if (!modelName.safeParse(value.model).success)
        ctx.addIssue({ code: "custom", path: ["model"], message: "Choose a model" });
      if (value.channels.length === 0)
        ctx.addIssue({ code: "custom", path: ["channels"], message: "Choose at least one channel" });
    }
    if (value.fallbackProviderId && !value.fallbackModel) {
      ctx.addIssue({ code: "custom", path: ["fallbackModel"], message: "Choose a fallback model" });
    }
    if (value.noAnswerMode === "escalate" && value.escalationMessage.trim() === "") {
      ctx.addIssue({
        code: "custom",
        path: ["escalationMessage"],
        message: "Enter what the agent says when it has no answer",
      });
    }
    if (new Set(value.channels).size !== value.channels.length) {
      ctx.addIssue({ code: "custom", path: ["channels"], message: "A channel is listed twice" });
    }
  });
export type AgentInput = z.infer<typeof agentInputSchema>;

/** Updates send the whole agent plus the version they started from (409 on a mismatch). */
export const agentUpdateSchema = z.object({ version: z.number().int() }).and(agentInputSchema);
export type AgentUpdate = z.infer<typeof agentUpdateSchema>;

/** Default instructions for a new agent. */
export const DEFAULT_INSTRUCTIONS = `You are the IT support assistant of our organization in this Slack channel.

Answer questions about our IT tools and accounts, such as passwords, email, laptops, Wi-Fi and software.
Stay silent on messages that are not questions for you: thanks, chat between colleagues, announcements, and requests that a person must carry out (for example "please create an account for …").
Keep answers short: a few sentences or steps.`;

/** Default instructions for a new Product Owner agent. */
export const DEFAULT_PRODUCT_OWNER_INSTRUCTIONS = `You are the product owner of our product in this Slack channel.

When the team discusses features, bugs or plans, give them context: the product's vision and roadmap, how the product works today, and related issues.
Keep answers short: a few sentences or a short list.`;

/** The default instructions of an agent with `role`. */
export function defaultInstructions(role: AgentRole): string {
  return role === "product_owner" ? DEFAULT_PRODUCT_OWNER_INSTRUCTIONS : DEFAULT_INSTRUCTIONS;
}

export const DEFAULT_ESCALATION_MESSAGE =
  "I couldn't find an answer to this. Someone from the team will get back to you.";

export const DEFAULT_HEADLINE_MESSAGE =
  "Please write your whole request in one message next time, so I can help right away. For now, I'll read your reply in this thread.";

// ---------------------------------------------------------------------------
// Test console and saved tests
// ---------------------------------------------------------------------------

/**
 * headline: the message only named a topic; the agent waits for the request
 * in its thread. note: a Product Owner added a note to a thread that went
 * quiet, unasked. drafted: a Product Owner posted an issue draft on request.
 */
export const OUTCOMES = [
  "pending",
  "answered",
  "silent",
  "headline",
  "no_answer",
  "error",
  "note",
  "drafted",
] as const;
export const outcomeSchema = z.enum(OUTCOMES);
export type Outcome = z.infer<typeof outcomeSchema>;

export const previewImageSchema = z.object({
  mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  /** Base64 without a data: prefix; at most about 5 MB. */
  data: z.string().max(7_000_000),
});

export const previewInputSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  /** Earlier messages of the thread, oldest first. */
  thread: z
    .array(z.object({ role: z.enum(["person", "agent"]), text: z.string().max(4000) }))
    .max(20)
    .default([]),
  images: z.array(previewImageSchema).max(3).default([]),
  /**
   * Answer as if the bot was mentioned. A Product Owner reads an unmentioned
   * message as a thread that went quiet (note or nothing).
   */
  mentioned: z.boolean().default(false),
  /** Test unsaved changes: the agent as edited in the form, instead of the saved one. */
  draft: agentInputSchema.optional(),
});
export type PreviewInput = z.input<typeof previewInputSchema>;

export const retrievedSourceSchema = z.object({
  /**
   * Reference the model cites: "S1" for a passage of a knowledge source; for
   * a Product Owner also "F1" for lines of a repository file and "I12" for issue #12.
   */
  ref: z.string(),
  /** The knowledge source, or the repository (`owner/name`) of a file or issue. */
  knowledgeSourceName: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  section: z.string().nullable(),
  text: z.string(),
});
export type RetrievedSource = z.infer<typeof retrievedSourceSchema>;

export const previewResultSchema = z.object({
  outcome: outcomeSchema,
  /** Why the agent answered or stayed silent, in its own words. */
  reason: z.string().nullable(),
  /** The knowledge searches; for a Product Owner also its repository tool calls, e.g. `read_file README.md`. */
  searchQueries: z.array(z.string()),
  sources: z.array(retrievedSourceSchema),
  /** Refs of the sources the answer cites. */
  citedRefs: z.array(z.string()),
  /** The message exactly as it would be posted to Slack (mrkdwn), or null when silent. */
  slackText: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  usedFallback: z.boolean(),
  error: z.string().nullable(),
  timings: z.object({
    triageMs: z.number().int().nullable(),
    searchMs: z.number().int().nullable(),
    answerMs: z.number().int().nullable(),
    totalMs: z.number().int(),
  }),
  usage: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }),
});
export type PreviewResult = z.infer<typeof previewResultSchema>;

/**
 * headline: the agent takes the question for a headline and waits for the
 * request. handoff: the agent leaves it to a person (no answer: the
 * escalation message, or nothing). Product Owners: note: it posts a note in
 * the thread (the question is the thread, not mentioned); draft: it drafts an
 * issue (the question mentions it and asks for one; nothing is created).
 */
export const TEST_EXPECTATIONS = ["answer", "silent", "headline", "handoff", "note", "draft"] as const;
export const testExpectationSchema = z.enum(TEST_EXPECTATIONS);
export type TestExpectation = z.infer<typeof testExpectationSchema>;

/** The expectations that fit an agent's role. */
export function testExpectationsFor(role: AgentRole): TestExpectation[] {
  return role === "product_owner"
    ? ["answer", "handoff", "silent", "note", "draft"]
    : ["answer", "silent", "headline", "handoff"];
}

export const agentTestSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  question: z.string(),
  expectation: testExpectationSchema,
  /** For "answer": the answer must cite this URL (optional). */
  expectedUrl: z.string().nullable(),
  /**
   * For "answer": phrases the answer must say (optional). With an expected
   * URL too, either is enough: the right facts from another page count.
   */
  mustSay: z.array(z.string()),
  /** For "answer": a sentence of the knowledge that answers the question; runs count whether the model got it. */
  evidence: z.string().nullable(),
  /** A topic-only message by the same person: the question is their reply under it. */
  headline: z.string().nullable(),
  /** The question mentions the bot. */
  mentioned: z.boolean(),
  lastRunAt: z.string().nullable(),
  lastPassed: z.boolean().nullable(),
  lastOutcome: outcomeSchema.nullable(),
  lastAnswer: z.string().nullable(),
  /** Why the last run failed, or null. */
  lastFailure: z.string().nullable(),
  createdAt: z.string(),
});
export type AgentTest = z.infer<typeof agentTestSchema>;

const emptyAsNull = (value: unknown) => (typeof value === "string" && value.trim() === "" ? null : value);

/** Phrases an answer must say: up to 10, each said as written (case and spaces aside). */
export const mustSaySchema = z.array(z.string().trim().min(1).max(200)).max(10);
/** A sentence of the knowledge that answers the question, as the pages have it. */
const evidenceSchema = z.string().trim().max(2000);

export const agentTestInputSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  expectation: testExpectationSchema,
  expectedUrl: z.preprocess(emptyAsNull, z.url().max(1000).nullable()),
  mustSay: mustSaySchema.default([]),
  evidence: z.preprocess(emptyAsNull, evidenceSchema.nullable()).default(null),
  headline: z.preprocess(emptyAsNull, z.string().trim().max(4000).nullable()).default(null),
  mentioned: z.boolean().default(false),
});
export type AgentTestInput = z.infer<typeof agentTestInputSchema>;

export const testScheduleInputSchema = z.object({ schedule: testScheduleSchema });

/** Who started a run: "Run all" on the page, the schedule, or `cli tests run`. */
export const TEST_RUN_TRIGGERS = ["manual", "schedule", "cli"] as const;
export type TestRunTrigger = (typeof TEST_RUN_TRIGGERS)[number];

/** "interrupted": the process stopped during the run (a deploy, for example). */
export const TEST_RUN_STATUSES = ["running", "done", "failed", "interrupted"] as const;
export type TestRunStatus = (typeof TEST_RUN_STATUSES)[number];

/** A run of all saved tests of an agent, without each test's verdict. */
export const testRunSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  trigger: z.enum(TEST_RUN_TRIGGERS),
  status: z.enum(TEST_RUN_STATUSES),
  /** Why the run failed, or null. */
  error: z.string().nullable(),
  /** Provider and model, e.g. "Anthropic claude-haiku-5-5". */
  model: z.string().nullable(),
  total: z.number().int(),
  /** Tests finished so far. */
  done: z.number().int(),
  passed: z.number().int(),
  /** Tests with an expected page; where a search ran; the page among the found passages; cited. */
  expectedTotal: z.number().int(),
  expectedSearched: z.number().int(),
  expectedFound: z.number().int(),
  expectedCited: z.number().int(),
  /** Tests with evidence; where a search ran; the evidence in a passage the model got. */
  evidenceTotal: z.number().int(),
  evidenceSearched: z.number().int(),
  evidenceFound: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Passed tests of the finished run before this one; null for the first. */
  previousPassed: z.number().int().nullable(),
});
export type TestRun = z.infer<typeof testRunSchema>;

export const testRunListSchema = z.object({
  schedule: testScheduleSchema,
  /** Newest first. */
  items: z.array(testRunSchema),
});
export type TestRunList = z.infer<typeof testRunListSchema>;

/** One test in a run, as it was then: the test may have changed or been deleted since. */
export const testRunItemSchema = z.object({
  testId: idSchema,
  question: z.string(),
  expectation: testExpectationSchema,
  expectedUrl: z.string().nullable(),
  mustSay: z.array(z.string()),
  evidence: z.string().nullable(),
  headline: z.string().nullable(),
  mentioned: z.boolean(),
  passed: z.boolean(),
  failure: z.string().nullable(),
  outcome: outcomeSchema,
  expectedPageFound: z.boolean().nullable(),
  expectedPageCited: z.boolean().nullable(),
  /** Whether a passage the model got had the evidence; null without evidence or a search. */
  evidenceFound: z.boolean().nullable(),
});
export type TestRunItem = z.infer<typeof testRunItemSchema>;

export const testRunDetailSchema = testRunSchema.extend({
  results: z.array(testRunItemSchema),
  /** The finished run before this one, to compare with; null for the first. */
  previous: testRunSchema.nullable(),
  /** Tests in both runs, unchanged, whose verdict changed: newly failing first. */
  changes: z.array(testRunItemSchema),
});
export type TestRunDetail = z.infer<typeof testRunDetailSchema>;

/**
 * A test that is run without being saved (`cli tests run --stdin`, one JSON
 * object per line). Other fields, such as a generator's notes, are ignored.
 */
export const testCaseSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  expectation: testExpectationSchema,
  expectedUrl: z.url().max(1000).nullish(),
  /** Left out, `cli tests import` keeps a saved test's phrases and evidence; [] and null clear them. */
  mustSay: mustSaySchema.optional(),
  evidence: evidenceSchema.min(1).nullish(),
  /** A topic-only message by the same person: the question is their reply under it. */
  headline: z.string().trim().min(1).max(4000).nullish(),
  /** The question mentions the bot. */
  mentioned: z.boolean().default(false),
});
export type TestCase = z.infer<typeof testCaseSchema>;

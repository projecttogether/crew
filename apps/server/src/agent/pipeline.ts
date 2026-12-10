import { z } from "zod";
import type { IssueDraftResult } from "./issue-drafts";
import type { AgentRole, NoAnswerMode, Outcome, ReplyMode, RetrievedSource } from "@crew/shared/api/agents";
import { LlmError, type ImageInput } from "../llm";
import { SearchError, type SourceConnection } from "../knowledge/search-api";
import type { GithubRepository } from "../github/snapshot";
import { logger } from "../logger";
import { searchKnowledge } from "./knowledge-search";
import { ModelCaller, userMessage, type ModelTarget } from "./model-caller";
import { runProductOwner } from "./product-owner";
import { answerSchema, emptyResult, errorMessage } from "./results";
import {
  ANSWER_JSON_SCHEMA,
  answerSystemPrompt,
  conversationBlock,
  sourcesBlock,
  TRIAGE_JSON_SCHEMA,
  triageSystemPrompt,
} from "./prompts";

export type { ModelTarget };

/** A Product Owner's repository: how to read it, and the files that go into every prompt. */
export type AgentRepository = GithubRepository & { contextFiles: string[] };

/** An agent with decrypted credentials, as the bot and the test console run it. */
export type AgentRuntime = {
  id: string | null;
  name: string;
  enabled: boolean;
  role: AgentRole;
  instructions: string;
  replyMode: ReplyMode;
  followUpsInThreads: boolean;
  noAnswerMode: NoAnswerMode;
  escalationMessage: string;
  headlineThreads: boolean;
  headlineMessage: string;
  displayName: string | null;
  iconUrl: string | null;
  readImages: boolean;
  channelIds: string[];
  main: ModelTarget | null;
  fallback: ModelTarget | null;
  sources: SourceConnection[];
  /** Product Owner only: its product repository (issue drafts go there); null for support agents. */
  repository: AgentRepository | null;
  /** Product Owner only: the other repositories it reads. */
  additionalRepositories: AgentRepository[];
  /** Product Owner: reads threads that went quiet and may add a note. */
  watchThreads: boolean;
};

export type ThreadMessage = { role: "person" | "agent"; text: string };

export type PipelineInput = {
  agent: AgentRuntime;
  question: string;
  thread: ThreadMessage[];
  images: ImageInput[];
  mentioned: boolean;
  /** E.g. that an attached image could not be read. */
  imageNote?: string | null;
  /** A thread reply, even when its earlier messages are unknown: never a headline. */
  inThread?: boolean;
  /** The poster's reply under their headline: their replies there are one request. */
  underHeadline?: boolean;
};

const UNDER_HEADLINE_NOTE =
  "The thread starts with a headline by this person. Their replies in the thread and the latest message together are their request: decide on and answer them as a whole.";

export type PipelineResult = {
  outcome: Exclude<Outcome, "pending">;
  reason: string | null;
  searchQueries: string[];
  sources: RetrievedSource[];
  /** Passages the search found; null when no search ran (no sources, or it failed). */
  sourcesFound: number | null;
  citedRefs: string[];
  /** The model's answer in Markdown when the outcome is "answered"; `replyFor` renders the Slack text. */
  answer: string | null;
  /**
   * Other data the model got besides `sources` (a Product Owner's context
   * files and tool results): the answer may link to URLs in them. Not stored.
   */
  dataTexts?: string[];
  /** A Product Owner's issue draft (outcome "drafted"). */
  issue?: IssueDraftResult | null;
  provider: string | null;
  model: string | null;
  usedFallback: boolean;
  error: string | null;
  timings: { triageMs: number | null; searchMs: number | null; answerMs: number | null; totalMs: number };
  usage: { inputTokens: number; outputTokens: number };
};

const triageSchema = z.object({
  respond: z.boolean(),
  // Providers without strict structured output may leave it out.
  headline: z.boolean().default(false),
  reason: z.string(),
  searchQueries: z.array(z.string()),
});

/**
 * The agent's work on one message, by its role: a support agent decides
 * whether to answer and what to search for, searches the knowledge sources,
 * then answers from what was found; a Product Owner answers with its
 * repository's tools (`runProductOwner`).
 */
export async function runPipeline(input: PipelineInput): Promise<PipelineResult> {
  if (input.agent.role === "product_owner") return runProductOwner(input);
  return runSupport(input);
}

async function runSupport(input: PipelineInput): Promise<PipelineResult> {
  const started = performance.now();
  const caller = new ModelCaller(input.agent);
  const images = input.agent.readImages ? input.images : [];
  const imageNote =
    input.imageNote ??
    (!input.agent.readImages && input.images.length > 0 ? "The person attached an image." : null);
  const note = [imageNote, input.underHeadline ? UNDER_HEADLINE_NOTE : null].filter(Boolean).join("\n");
  const conversation = conversationBlock(input.thread, input.question, input.mentioned, note || null);
  const result = emptyResult();
  const finish = () => {
    result.provider = caller.provider;
    result.model = caller.model;
    result.usedFallback = caller.usedFallback;
    result.usage = { inputTokens: caller.inputTokens, outputTokens: caller.outputTokens };
    result.timings.totalMs = Math.round(performance.now() - started);
    return result;
  };

  try {
    let stepStarted = performance.now();
    const triage = await caller.call(
      {
        system: triageSystemPrompt(input.agent.instructions),
        messages: [userMessage(conversation, images)],
        schemaName: "triage",
        jsonSchema: TRIAGE_JSON_SCHEMA,
      },
      triageSchema,
    );
    result.timings.triageMs = Math.round(performance.now() - stepStarted);
    result.reason = triage.reason.trim().slice(0, 500) || null;
    if (!triage.respond) {
      // Only a top-level message can be a headline: its thread is where the request follows.
      const topLevel = !input.inThread && input.thread.length === 0;
      const headline = triage.headline && input.agent.headlineThreads && topLevel;
      result.outcome = headline ? "headline" : "silent";
      return finish();
    }

    const queries = triage.searchQueries
      .map((query) => query.trim().slice(0, 500))
      .filter(Boolean)
      .slice(0, 3);
    result.searchQueries = queries.length > 0 ? queries : [input.question.slice(0, 500)];
    stepStarted = performance.now();
    result.sources = await searchKnowledge(input.agent.sources, result.searchQueries);
    if (input.agent.sources.length > 0) result.sourcesFound = result.sources.length;
    result.timings.searchMs = Math.round(performance.now() - stepStarted);

    stepStarted = performance.now();
    const answer = await caller.call(
      {
        system: answerSystemPrompt(input.agent.instructions),
        messages: [userMessage(`${sourcesBlock(result.sources)}\n\n${conversation}`, images)],
        schemaName: "answer",
        jsonSchema: ANSWER_JSON_SCHEMA,
      },
      answerSchema,
    );
    result.timings.answerMs = Math.round(performance.now() - stepStarted);
    const refs = new Set(result.sources.map((source) => source.ref));
    result.citedRefs = [...new Set(answer.citedRefs.map((ref) => ref.trim()))].filter((ref) => refs.has(ref));

    if (answer.status === "answered" && answer.answer.trim() !== "") {
      result.outcome = "answered";
      result.answer = answer.answer;
    } else {
      result.outcome = "no_answer";
      result.citedRefs = [];
    }
    return finish();
  } catch (error) {
    result.outcome = "error";
    result.error = errorMessage(error);
    if (!(error instanceof LlmError) && !(error instanceof SearchError)) {
      logger.error({ err: error, agentId: input.agent.id }, "agent pipeline failed");
    }
    return finish();
  }
}

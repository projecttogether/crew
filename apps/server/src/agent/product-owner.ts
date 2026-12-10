import { sameRepository, type RetrievedSource } from "@crew/shared/api/agents";
import { LlmError } from "../llm";
import { SearchError } from "../knowledge/search-api";
import { GithubError } from "../github/client";
import { logger } from "../logger";
import { searchKnowledge } from "./knowledge-search";
import { ModelCaller, userMessage } from "./model-caller";
import {
  contextFilesBlock,
  conversationBlock,
  FINAL_ANSWER_DESCRIPTION,
  PRODUCT_OWNER_JSON_SCHEMA,
  productOwnerSystemPrompt,
  sourcesBlock,
} from "./prompts";
import { describeCall, RefBook, repositoryTools } from "./repo-tools";
import { loadRepositories, repositoryName } from "./repositories";
import { runToolLoop } from "./tool-loop";
import type { PipelineInput, PipelineResult } from "./pipeline";
import { emptyResult, errorMessage, productOwnerAnswerSchema } from "./results";
import { cleanIssueText, draftIssueBody, inRepository, removeContacts } from "./issue-drafts";
import { linkableUrls } from "./reply";

const SEARCH_FIRST =
  "Before you draft an issue, call search_issues to look for an existing issue that covers it. When one does, answer with that issue instead of a draft.";

/**
 * Whether the model looked for existing issues in the product repository
 * (where a draft goes): a search_issues call there that returned a result.
 */
const searched = (calls: { name: string; input: unknown; ok: boolean }[], product: string) =>
  calls.some((call) => {
    if (call.name !== "search_issues" || !call.ok) return false;
    const repository = (call.input as { repository?: unknown } | null)?.repository;
    return typeof repository !== "string" || repository.trim() === "" || sameRepository(repository, product);
  });

/**
 * A Product Owner's work on a message that mentions it: the repository's
 * snapshot, its context files and the agent's knowledge passages go into the
 * prompt; the model reads more with the repository's tools and answers with
 * final_answer. Answered, no answer, an issue draft (when asked for one, after
 * a search for an existing issue) or an error, never silent.
 */
export async function runProductOwner(input: PipelineInput): Promise<PipelineResult> {
  const started = performance.now();
  const caller = new ModelCaller(input.agent);
  const result = emptyResult();
  const finish = () => {
    result.provider = caller.provider;
    result.model = caller.model;
    result.usedFallback = caller.usedFallback;
    result.usage = { inputTokens: caller.inputTokens, outputTokens: caller.outputTokens };
    result.timings.totalMs = Math.round(performance.now() - started);
    return result;
  };
  const images = input.agent.readImages ? input.images : [];
  const imageNote =
    input.imageNote ??
    (!input.agent.readImages && input.images.length > 0 ? "The person attached an image." : null);

  try {
    let stepStarted = performance.now();
    const repositories = await loadRepositories(input.agent);
    const snapshot = repositories[0]!.snapshot!;
    const product = repositoryName(repositories[0]!.repo);
    const refs = new RefBook(product);
    const context = contextFilesBlock(
      repositories.map((loaded) => ({ snapshot: loaded.snapshot, contextFiles: loaded.repo.contextFiles })),
      (read, path, lines, total, text) => refs.fileRange(read, path, 1, lines, total, text),
    );
    let passages: RetrievedSource[] = [];
    if (input.agent.sources.length > 0) {
      // No triage step: the message itself is the query.
      result.searchQueries = [input.question.slice(0, 500)];
      passages = await searchKnowledge(input.agent.sources, result.searchQueries);
    }
    result.timings.searchMs = Math.round(performance.now() - stepStarted);

    stepStarted = performance.now();
    const conversation = conversationBlock(input.thread, input.question, input.mentioned, imageNote);
    const data = [context.block, input.agent.sources.length > 0 ? sourcesBlock(passages) : null, conversation]
      .filter(Boolean)
      .join("\n\n");
    const loop = await runToolLoop({
      caller,
      system: productOwnerSystemPrompt(
        input.agent.instructions,
        repositories,
        input.agent.sources.length > 0,
        new Date(),
      ),
      content: userMessage(data, images).content,
      tools: repositoryTools(repositories, refs),
      final: {
        description: FINAL_ANSWER_DESCRIPTION,
        inputSchema: PRODUCT_OWNER_JSON_SCHEMA,
        schema: productOwnerAnswerSchema,
        check: (value, calls) =>
          value.status === "draft_issue" && !searched(calls, product) ? SEARCH_FIRST : null,
      },
    });
    result.timings.answerMs = Math.round(performance.now() - stepStarted);
    result.searchQueries = [...result.searchQueries, ...loop.calls.map(describeCall)];
    result.sources = [...passages, ...refs.sources];
    result.sourcesFound = result.sources.length;
    result.dataTexts = [...context.texts, ...loop.outputs];
    const known = new Set(result.sources.map((source) => source.ref));
    const answer = loop.value;
    const cited = () =>
      [...new Set(answer.citedRefs.map((ref) => ref.trim()))].filter((ref) => known.has(ref));
    if (answer.status === "draft_issue" && answer.issue) {
      const citedRefs = cited();
      // The issue is public: links only into the repository and to what the
      // model read, no Slack mentions, no contact details.
      const own = (url: string | null) => url !== null && inRepository(url, snapshot.repository);
      const linkable = new Set(
        linkableUrls(result.sources, input.agent.instructions, result.dataTexts ?? []).filter(own),
      );
      const title = removeContacts(cleanIssueText(answer.issue.title, new Set()))
        .replace(/\s+/g, " ")
        .slice(0, 80)
        .trim();
      const body = draftIssueBody(
        answer.issue.body,
        result.sources.filter((source) => citedRefs.includes(source.ref) && own(source.url)),
        linkable,
      );
      if (!searched(loop.calls, product)) {
        result.outcome = "no_answer";
        result.reason = "Could not check the existing issues, so no issue was drafted";
      } else if (!title || !body) {
        result.outcome = "no_answer";
        result.reason = "The draft had no usable title or description";
      } else {
        result.outcome = "drafted";
        result.answer = answer.answer.trim() || null;
        result.citedRefs = citedRefs;
        result.issue = {
          repository: snapshot.repository,
          kind: answer.issue.kind,
          title,
          body,
          canCreate: snapshot.access === "app",
        };
      }
    } else if (answer.status === "answered" && answer.answer.trim() !== "") {
      result.outcome = "answered";
      result.answer = answer.answer;
      result.citedRefs = cited();
    } else {
      result.outcome = "no_answer";
    }
    return finish();
  } catch (error) {
    result.outcome = "error";
    result.error = errorMessage(error);
    if (!(error instanceof LlmError) && !(error instanceof SearchError) && !(error instanceof GithubError)) {
      logger.error({ err: error, agentId: input.agent.id }, "product owner failed");
    } else if (error instanceof GithubError) {
      logger.warn(
        { agentId: input.agent.id, code: error.code },
        "product owner could not read its repository",
      );
    }
    return finish();
  }
}

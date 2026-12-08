import type { RetrievedSource } from "@crew/shared/api/agents";
import { LlmError } from "../llm";
import { SearchError } from "../knowledge/search-api";
import { GithubError } from "../github/client";
import { getSnapshot } from "../github/snapshot";
import { logger } from "../logger";
import { searchKnowledge } from "./knowledge-search";
import { ModelCaller, userMessage } from "./model-caller";
import {
  ANSWER_JSON_SCHEMA,
  contextFilesBlock,
  conversationBlock,
  FINAL_ANSWER_DESCRIPTION,
  productOwnerSystemPrompt,
  sourcesBlock,
} from "./prompts";
import { describeCall, RefBook, repositoryTools } from "./repo-tools";
import { runToolLoop } from "./tool-loop";
import type { PipelineInput, PipelineResult } from "./pipeline";
import { answerSchema, emptyResult, errorMessage } from "./results";

/**
 * A Product Owner's work on a message that mentions it: the repository's
 * snapshot, its context files and the agent's knowledge passages go into the
 * prompt; the model reads more with the repository's tools and answers with
 * final_answer. Answered, no answer or an error, never silent.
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
    const repository = input.agent.repository;
    if (!repository) throw new GithubError("not_configured", "The agent has no repository");
    let stepStarted = performance.now();
    const snapshot = await getSnapshot(repository);
    const refs = new RefBook(snapshot);
    const context = contextFilesBlock(snapshot, repository.contextFiles, (path, lines, total, text) =>
      refs.fileRange(path, 1, lines, total, text),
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
        snapshot.repository,
        snapshot.commit,
        input.agent.sources.length > 0,
      ),
      content: userMessage(data, images).content,
      tools: repositoryTools(repository, snapshot, refs),
      final: { description: FINAL_ANSWER_DESCRIPTION, inputSchema: ANSWER_JSON_SCHEMA, schema: answerSchema },
    });
    result.timings.answerMs = Math.round(performance.now() - stepStarted);
    result.searchQueries = [...result.searchQueries, ...loop.calls.map(describeCall)];
    result.sources = [...passages, ...refs.sources];
    result.sourcesFound = result.sources.length;
    result.dataTexts = [...context.texts, ...loop.outputs];
    const known = new Set(result.sources.map((source) => source.ref));
    const answer = loop.value;
    if (answer.status === "answered" && answer.answer.trim() !== "") {
      result.outcome = "answered";
      result.answer = answer.answer;
      result.citedRefs = [...new Set(answer.citedRefs.map((ref) => ref.trim()))].filter((ref) =>
        known.has(ref),
      );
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

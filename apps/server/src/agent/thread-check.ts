import { z } from "zod";
import type { RetrievedSource } from "@crew/shared/api/agents";
import { LlmError } from "../llm";
import { SearchError } from "../knowledge/search-api";
import { GithubError } from "../github/client";
import { getSnapshot } from "../github/snapshot";
import { logger } from "../logger";
import { searchKnowledge } from "./knowledge-search";
import { ModelCaller, userMessage } from "./model-caller";
import {
  contextFilesBlock,
  discussionBlock,
  GATE_JSON_SCHEMA,
  gateSystemPrompt,
  NOTE_FINAL_DESCRIPTION,
  NOTE_JSON_SCHEMA,
  noteSystemPrompt,
  sourcesBlock,
} from "./prompts";
import { describeCall, RefBook, repositoryTools } from "./repo-tools";
import { runToolLoop } from "./tool-loop";
import type { AgentRuntime, PipelineResult } from "./pipeline";
import { emptyResult, errorMessage } from "./results";

/** A message of a thread as a check reads it: its author ("person 1", …) and its text. */
export type DiscussionMessage = { author: string; text: string };

export type ThreadCheckInput = { agent: AgentRuntime; messages: DiscussionMessage[] };

const gateSchema = z.object({ speak: z.boolean(), reason: z.string() });

const noteSchema = z.object({
  status: z.enum(["note", "silent"]),
  note: z.string(),
  citedRefs: z.array(z.string()),
});

/**
 * A Product Owner's look at a thread that went quiet, unasked: one model
 * call (the gate, with the context files and the thread, no tools) decides
 * whether a note would add something; only then the tool loop writes the
 * note, or decides to stay silent after all. Outcomes: `note`, `silent` or
 * `error`; the posted links come from the cited refs (`replyFor`).
 */
export async function runThreadCheck(input: ThreadCheckInput): Promise<PipelineResult> {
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

  try {
    const repository = input.agent.repository;
    if (!repository) throw new GithubError("not_configured", "The agent has no repository");
    let stepStarted = performance.now();
    const snapshot = await getSnapshot(repository);
    const refs = new RefBook(snapshot);
    const context = contextFilesBlock(snapshot, repository.contextFiles, (path, lines, total, text) =>
      refs.fileRange(path, 1, lines, total, text),
    );
    const discussion = discussionBlock(input.messages);

    const gate = await caller.call(
      {
        system: gateSystemPrompt(input.agent.instructions, snapshot.repository),
        messages: [userMessage(`${context.block}\n\n${discussion}`, [])],
        schemaName: "gate",
        jsonSchema: GATE_JSON_SCHEMA,
      },
      gateSchema,
    );
    result.timings.triageMs = Math.round(performance.now() - stepStarted);
    result.reason = gate.reason.trim().slice(0, 500) || null;
    if (!gate.speak) {
      result.outcome = "silent";
      return finish();
    }

    let passages: RetrievedSource[] = [];
    if (input.agent.sources.length > 0) {
      // As for a mention: the newest message is the query.
      stepStarted = performance.now();
      result.searchQueries = [(input.messages.at(-1)?.text ?? "").slice(0, 500)];
      passages = await searchKnowledge(input.agent.sources, result.searchQueries);
      result.timings.searchMs = Math.round(performance.now() - stepStarted);
    }

    stepStarted = performance.now();
    const hasKnowledge = input.agent.sources.length > 0;
    const data = [context.block, hasKnowledge ? sourcesBlock(passages) : null, discussion]
      .filter(Boolean)
      .join("\n\n");
    const loop = await runToolLoop({
      caller,
      system: noteSystemPrompt(input.agent.instructions, snapshot.repository, snapshot.commit, hasKnowledge),
      content: userMessage(data, []).content,
      tools: repositoryTools(repository, snapshot, refs),
      final: { description: NOTE_FINAL_DESCRIPTION, inputSchema: NOTE_JSON_SCHEMA, schema: noteSchema },
    });
    result.timings.answerMs = Math.round(performance.now() - stepStarted);
    result.searchQueries = [...result.searchQueries, ...loop.calls.map(describeCall)];
    result.sources = [...passages, ...refs.sources];
    result.sourcesFound = result.sources.length;
    result.dataTexts = [...context.texts, ...loop.outputs];
    const known = new Set(result.sources.map((source) => source.ref));
    if (loop.value.status === "note" && loop.value.note.trim() !== "") {
      result.outcome = "note";
      result.answer = loop.value.note;
      result.citedRefs = [...new Set(loop.value.citedRefs.map((ref) => ref.trim()))].filter((ref) =>
        known.has(ref),
      );
    } else {
      result.outcome = "silent";
    }
    return finish();
  } catch (error) {
    result.outcome = "error";
    result.error = errorMessage(error);
    if (!(error instanceof LlmError) && !(error instanceof SearchError) && !(error instanceof GithubError)) {
      logger.error({ err: error, agentId: input.agent.id }, "thread check failed");
    } else if (error instanceof GithubError) {
      logger.warn(
        { agentId: input.agent.id, code: error.code },
        "thread check could not read the repository",
      );
    }
    return finish();
  }
}

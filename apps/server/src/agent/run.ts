import { LlmError, type ImageInput } from "../llm";
import { SearchError } from "../knowledge/search-api";
import { GithubError } from "../github/client";
import { logger } from "../logger";
import { ModelCaller } from "./model-caller";
import { emptyResult, errorMessage } from "./results";
import type { AgentRuntime, PipelineInput, PipelineResult } from "./pipeline";

/** An agent's run in progress: the work fills in `result` and calls models through `caller`. */
export type AgentRun = {
  agent: AgentRuntime;
  caller: ModelCaller;
  result: PipelineResult;
  /** Does a step and stores how long it took; a step that fails has no time. */
  timed<T>(step: "triageMs" | "searchMs" | "answerMs", work: () => Promise<T>): Promise<T>;
  /** The refs an answer cites, each once: only those of `result.sources`, never one the model made up. */
  cited(refs: string[]): string[];
};

/** The images the model sees, and the note about those it does not. */
export function imagesFor(input: PipelineInput): { images: ImageInput[]; imageNote: string | null } {
  if (input.agent.readImages) return { images: input.images, imageNote: input.imageNote ?? null };
  const unread = input.images.length > 0 ? "The person attached an image." : null;
  return { images: [], imageNote: input.imageNote ?? unread };
}

/**
 * Runs an agent's work and always returns a result: what the work set, with
 * the provider, the tokens and the time. When the work throws, the outcome is
 * `error` with a message an admin can act on. `name` names the work in the
 * logs: what fails outside the app (a model, a search) is not logged as an
 * error, a repository that could not be read as a warning.
 */
export async function runAgent(
  agent: AgentRuntime,
  name: string,
  work: (run: AgentRun) => Promise<void>,
): Promise<PipelineResult> {
  const started = performance.now();
  const caller = new ModelCaller(agent);
  const result = emptyResult();
  try {
    await work({
      agent,
      caller,
      result,
      timed: async (step, run) => {
        const stepStarted = performance.now();
        const value = await run();
        result.timings[step] = Math.round(performance.now() - stepStarted);
        return value;
      },
      cited: (refs) => {
        const known = new Set(result.sources.map((source) => source.ref));
        return [...new Set(refs.map((ref) => ref.trim()))].filter((ref) => known.has(ref));
      },
    });
  } catch (error) {
    result.outcome = "error";
    result.error = errorMessage(error);
    if (error instanceof GithubError) {
      logger.warn({ agentId: agent.id, code: error.code }, `${name} could not read the repository`);
    } else if (!(error instanceof LlmError) && !(error instanceof SearchError)) {
      logger.error({ err: error, agentId: agent.id }, `${name} failed`);
    }
  }
  result.provider = caller.provider;
  result.model = caller.model;
  result.usedFallback = caller.usedFallback;
  result.usage = { inputTokens: caller.inputTokens, outputTokens: caller.outputTokens };
  result.timings.totalMs = Math.round(performance.now() - started);
  return result;
}

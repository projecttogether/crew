import { z } from "zod";
import { LlmError } from "../llm";
import { SearchError } from "../knowledge/search-api";
import { GithubError } from "../github/client";
import type { PipelineResult } from "./pipeline";

/** The answer step's object: the support agent's answer call and the Product Owner's final_answer. */
export const answerSchema = z.object({
  status: z.enum(["answered", "no_answer"]),
  answer: z.string(),
  citedRefs: z.array(z.string()),
});

export function errorMessage(error: unknown): string {
  if (error instanceof LlmError || error instanceof SearchError || error instanceof GithubError)
    return error.message;
  return "Unexpected error";
}

/** An empty result to fill in: an error until the agent's work ends otherwise. */
export function emptyResult(): PipelineResult {
  return {
    outcome: "error",
    reason: null,
    searchQueries: [],
    sources: [],
    sourcesFound: null,
    citedRefs: [],
    answer: null,
    provider: null,
    model: null,
    usedFallback: false,
    error: null,
    timings: { triageMs: null, searchMs: null, answerMs: null, totalMs: 0 },
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

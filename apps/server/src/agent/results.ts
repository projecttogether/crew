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

/** An issue a Product Owner drafted (final_answer's `issue`). */
const issueSchema = z.object({
  kind: z.enum(["feature", "bug", "documentation"]),
  // Cut to 80 characters once Slack markup is removed.
  title: z.string().trim().min(1),
  body: z.string().trim().min(1),
});

/** A Product Owner's final_answer: the answer, plus an issue draft when one was asked for. */
export const productOwnerAnswerSchema = answerSchema
  .extend({
    status: z.enum(["answered", "no_answer", "draft_issue"]),
    // Providers without strict structured output may leave it out.
    issue: issueSchema.nullable().default(null),
  })
  .refine((answer) => answer.status !== "draft_issue" || answer.issue !== null, {
    message: 'a draft needs the issue (kind, title and body) when status is "draft_issue"',
    path: ["issue"],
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

import type { AppSettings } from "@crew/shared/api/settings";
import type { PipelineResult } from "../agent/pipeline";
import type { Reply } from "../agent/reply";

export type Retention = Pick<AppSettings, "retentionDays">;

/** What people wrote, as an exchange keeps it: only while texts are kept at all. */
export const questionColumn = (settings: Retention, text: string): string | null =>
  settings.retentionDays > 0 ? text.slice(0, 4000) : null;

/**
 * What an exchange keeps of an agent's run, for an answered message as for a
 * checked thread: the texts (answer, reason, search queries) only while texts
 * are kept at all, and of the sources the titles and links of the cited ones.
 * An error keeps no answer: the error message is a reply, not an answer.
 * `result` is null when the run itself broke off; `postError` when the reply
 * could not be posted.
 */
export function resultColumns(
  settings: Retention,
  result: PipelineResult | null,
  reply: Reply | null,
  postError: string | null = null,
) {
  const keepText = settings.retentionDays > 0;
  const cited = result ? result.sources.filter((source) => result.citedRefs.includes(source.ref)) : [];
  return {
    outcome: postError ? ("error" as const) : (result?.outcome ?? "error"),
    answer: keepText && result?.outcome !== "error" ? (reply?.text ?? null) : null,
    reason: keepText ? (result?.reason ?? null) : null,
    searchQueries: keepText ? (result?.searchQueries ?? []) : [],
    sources: cited.map((source) => ({ title: source.title, url: source.url })),
    sourcesFound: result?.sourcesFound ?? null,
    provider: result?.provider ?? null,
    model: result?.model ?? null,
    usedFallback: result?.usedFallback ?? false,
    error: postError ?? result?.error ?? null,
    inputTokens: result?.usage.inputTokens ?? 0,
    outputTokens: result?.usage.outputTokens ?? 0,
  };
}

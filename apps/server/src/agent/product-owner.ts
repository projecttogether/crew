import { sameRepository } from "@crew/shared/api/agents";
import {
  conversationBlock,
  FINAL_ANSWER_DESCRIPTION,
  PRODUCT_OWNER_JSON_SCHEMA,
  productOwnerSystemPrompt,
} from "./prompts";
import type { PipelineInput, PipelineResult } from "./pipeline";
import { openRepositories } from "./repository-reader";
import { productOwnerAnswerSchema } from "./results";
import { imagesFor, runAgent } from "./run";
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
export function runProductOwner(input: PipelineInput): Promise<PipelineResult> {
  const { agent } = input;
  const { images, imageNote } = imagesFor(input);

  return runAgent(agent, "product owner", async (run) => {
    const { result, timed, cited } = run;
    const reader = await timed("searchMs", async () => {
      const opened = await openRepositories(run);
      // No triage step: the message itself is the query.
      await opened.searchKnowledge(input.question);
      return opened;
    });
    const { product } = reader;
    const snapshot = reader.repositories[0]!.snapshot!;
    const { value: answer, calls } = await timed("answerMs", () =>
      reader.ask({
        system: productOwnerSystemPrompt,
        conversation: conversationBlock(input.thread, input.question, input.mentioned, imageNote),
        images,
        final: {
          description: FINAL_ANSWER_DESCRIPTION,
          inputSchema: PRODUCT_OWNER_JSON_SCHEMA,
          schema: productOwnerAnswerSchema,
          check: (value, calls) =>
            value.status === "draft_issue" && !searched(calls, product) ? SEARCH_FIRST : null,
        },
      }),
    );
    if (answer.status === "draft_issue" && answer.issue) {
      const citedRefs = cited(answer.citedRefs);
      // The issue is public: links only into the repository and to what the
      // model read, no Slack mentions, no contact details.
      const own = (url: string | null) => url !== null && inRepository(url, snapshot.repository);
      const linkable = new Set(
        linkableUrls(result.sources, agent.instructions, result.dataTexts ?? []).filter(own),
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
      if (!searched(calls, product)) {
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
      result.citedRefs = cited(answer.citedRefs);
    } else {
      result.outcome = "no_answer";
    }
  });
}

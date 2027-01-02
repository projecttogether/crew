import type { RetrievedSource } from "@crew/shared/api/agents";
import type { ImageInput } from "../llm";
import { searchKnowledge } from "./knowledge-search";
import { userMessage } from "./model-caller";
import { contextFilesBlock, sourcesBlock } from "./prompts";
import { describeCall, RefBook, repositoryTools } from "./repo-tools";
import { loadRepositories, repositoryName, type LoadedRepository } from "./repositories";
import type { AgentRun } from "./run";
import { runToolLoop, type ToolLoopOptions, type ToolLoopResult } from "./tool-loop";

/** What a Product Owner reads for a run, the same for a mention and for a quiet thread. */
export type RepositoryReader = {
  /** `owner/name` of the product repository. */
  product: string;
  /** The product repository first; the others may hold an error instead of a snapshot. */
  repositories: LoadedRepository[];
  /** The context files, as data for a prompt. */
  contextBlock: string;
  /** Searches the agent's knowledge sources, when it has any, for `ask`. */
  searchKnowledge(question: string): Promise<void>;
  /**
   * Gives the model the context files, the found passages and `conversation`,
   * lets it read more with the repositories' tools, and returns its final
   * answer. What it read goes into the run's result, so that its refs can be cited.
   */
  ask<T>(request: {
    system: (instructions: string, repositories: LoadedRepository[], knowledge: boolean, now: Date) => string;
    conversation: string;
    images: ImageInput[];
    final: ToolLoopOptions<T>["final"];
  }): Promise<Pick<ToolLoopResult<T>, "value" | "calls">>;
};

/** Reads the repositories' snapshots; throws the GithubError of an unreadable product repository. */
export async function openRepositories(run: AgentRun): Promise<RepositoryReader> {
  const { agent, caller, result } = run;
  const repositories = await loadRepositories(agent);
  const product = repositoryName(repositories[0]!.repo);
  const refs = new RefBook(product);
  const context = contextFilesBlock(
    repositories.map((loaded) => ({ snapshot: loaded.snapshot, contextFiles: loaded.repo.contextFiles })),
    (read, path, lines, total, text) => refs.fileRange(read, path, 1, lines, total, text),
  );
  const hasKnowledge = agent.sources.length > 0;
  let passages: RetrievedSource[] = [];
  return {
    product,
    repositories,
    contextBlock: context.block,
    async searchKnowledge(question) {
      if (!hasKnowledge) return;
      result.searchQueries = [question.slice(0, 500)];
      passages = await searchKnowledge(agent.sources, result.searchQueries);
    },
    async ask({ system, conversation, images, final }) {
      const data = [context.block, hasKnowledge ? sourcesBlock(passages) : null, conversation]
        .filter(Boolean)
        .join("\n\n");
      const { value, calls, outputs } = await runToolLoop({
        caller,
        system: system(agent.instructions, repositories, hasKnowledge, new Date()),
        content: userMessage(data, images).content,
        tools: repositoryTools(repositories, refs),
        final,
      });
      result.searchQueries = [...result.searchQueries, ...calls.map(describeCall)];
      result.sources = [...passages, ...refs.sources];
      result.sourcesFound = result.sources.length;
      result.dataTexts = [...context.texts, ...outputs];
      return { value, calls };
    },
  };
}

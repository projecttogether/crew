import { GithubError } from "../github/client";
import { getSnapshot, type Snapshot } from "../github/snapshot";
import type { AgentRepository, AgentRuntime } from "./pipeline";

/** A Product Owner's repositories: the product repository first, then the additional ones. */
export function agentRepositories(
  agent: Pick<AgentRuntime, "repository" | "additionalRepositories">,
): AgentRepository[] {
  return agent.repository ? [agent.repository, ...agent.additionalRepositories] : [];
}

/** `owner/name` */
export const repositoryName = (repo: { owner: string; name: string }) => `${repo.owner}/${repo.name}`;

/** A repository as the tools read it: its snapshot, or why it could not be read. */
export type LoadedRepository = {
  repo: AgentRepository;
  snapshot: Snapshot | null;
  error: GithubError | null;
};

/**
 * The snapshots of a Product Owner's repositories, read at the same time.
 * The product repository must be readable: its GithubError is thrown. Another
 * repository that fails stays in the list with its error, so that the agent
 * still answers from the others and can say which one it could not read.
 */
export async function loadRepositories(
  agent: Pick<AgentRuntime, "repository" | "additionalRepositories">,
): Promise<LoadedRepository[]> {
  const repos = agentRepositories(agent);
  if (repos.length === 0) throw new GithubError("not_configured", "The agent has no repository");
  const results = await Promise.allSettled(repos.map((repo) => getSnapshot(repo)));
  const loaded = results.map((result, index): LoadedRepository => {
    const repo = repos[index]!;
    if (result.status === "fulfilled") return { repo, snapshot: result.value, error: null };
    const error =
      result.reason instanceof GithubError
        ? result.reason
        : new GithubError("unavailable", "Could not read the repository");
    return { repo, snapshot: null, error };
  });
  if (loaded[0]!.error) throw loaded[0]!.error;
  return loaded;
}

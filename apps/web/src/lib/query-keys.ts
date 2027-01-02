import { useQueryClient, type QueryKey } from "@tanstack/react-query";

/**
 * The keys of the cached data that more than one area reads or refreshes, and
 * what each change makes out of date. Keys are only written here, so that a
 * renamed key cannot leave a page showing old data.
 */

export const statusKey = ["status"] as const;

export const providerKeys = {
  all: ["providers"] as const,
  list: ["providers", "list"] as const,
  models: (id: string) => ["providers", "models", id] as const,
};

export const knowledgeKeys = { all: ["knowledge"] as const, list: ["knowledge", "list"] as const };

export const slackKeys = {
  all: ["slack"] as const,
  settings: ["slack", "settings"] as const,
  channels: ["slack", "channels"] as const,
  manifest: (name: string) => ["slack", "manifest", name] as const,
};

export const githubKeys = { settings: ["github", "settings"] as const };

const agentRepositories = ["agents", "repositories"] as const;

export const agentKeys = {
  all: ["agents"] as const,
  list: ["agents", "list"] as const,
  detail: (id: string) => ["agents", "detail", id] as const,
  tests: (id: string) => ["agents", "tests", id] as const,
  runs: (id: string) => ["agents", "test-runs", id] as const,
  run: (id: string, runId: string) => ["agents", "test-runs", id, runId] as const,
  repositories: (id: string) => [...agentRepositories, id] as const,
};

/** What is out of date after a change; `statusKey` holds the overview's setup checklist. */
const AFFECTED = {
  providers: [providerKeys.all, statusKey],
  knowledge: [knowledgeKeys.all, statusKey],
  slack: [slackKeys.all, statusKey],
  // Product Owners read their repositories with the new App.
  github: [agentRepositories],
  // Channel assignments, and how many agents use a provider or a knowledge source.
  agents: [agentKeys.all, slackKeys.channels, providerKeys.list, knowledgeKeys.list, statusKey],
} satisfies Record<string, QueryKey[]>;

/** Reloads everything a saved change affects; resolves when the shown data is new. */
export function useRefreshAfter(change: keyof typeof AFFECTED) {
  const client = useQueryClient();
  return () => Promise.all(AFFECTED[change].map((queryKey) => client.invalidateQueries({ queryKey })));
}

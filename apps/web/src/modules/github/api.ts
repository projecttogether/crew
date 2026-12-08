import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GithubCheckResult, GithubSettings, GithubSettingsUpdate } from "@crew/shared/api/github";
import { api } from "@/lib/api";

export const githubKeys = {
  all: ["github"] as const,
  settings: ["github", "settings"] as const,
};

/** Admins only. */
export function useGithubSettings() {
  return useQuery({ queryKey: githubKeys.settings, queryFn: () => api.get<GithubSettings>("/github") });
}

export function useUpdateGithub() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: GithubSettingsUpdate) => api.patch<GithubSettings>("/github", input),
    onSuccess: (settings) => {
      client.setQueryData(githubKeys.settings, settings);
      // Product Owners read their repositories with the new App.
      return client.invalidateQueries({ queryKey: ["agents", "repository"] });
    },
  });
}

export function useCheckGithub() {
  return useMutation({ mutationFn: () => api.post<GithubCheckResult>("/github/check") });
}

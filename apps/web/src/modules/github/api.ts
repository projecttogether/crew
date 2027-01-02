import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GithubCheckResult, GithubSettings, GithubSettingsUpdate } from "@crew/shared/api/github";
import { api } from "@/lib/api";
import { githubKeys, useRefreshAfter } from "@/lib/query-keys";

/** Admins only. */
export function useGithubSettings() {
  return useQuery({ queryKey: githubKeys.settings, queryFn: () => api.get<GithubSettings>("/github") });
}

export function useUpdateGithub() {
  const client = useQueryClient();
  const refresh = useRefreshAfter("github");
  return useMutation({
    mutationFn: (input: GithubSettingsUpdate) => api.patch<GithubSettings>("/github", input),
    onSuccess: (settings) => {
      client.setQueryData(githubKeys.settings, settings);
      return refresh();
    },
  });
}

export function useCheckGithub() {
  return useMutation({ mutationFn: () => api.post<GithubCheckResult>("/github/check") });
}

import { useMutation, useQuery } from "@tanstack/react-query";
import type {
  KnowledgeSource,
  KnowledgeSourceCreate,
  KnowledgeSourceUpdate,
  KnowledgeTestResult,
} from "@crew/shared/api/knowledge";
import { api } from "@/lib/api";
import { knowledgeKeys, useRefreshAfter } from "@/lib/query-keys";

/** Every signed-in role may read the list (the agent form picks from it). */
export const knowledgeSourcesQuery = {
  queryKey: knowledgeKeys.list,
  queryFn: () => api.get<{ items: KnowledgeSource[] }>("/knowledge-sources").then((data) => data.items),
};

export function useKnowledgeSources() {
  return useQuery(knowledgeSourcesQuery);
}

export function useCreateKnowledgeSource() {
  return useMutation({
    mutationFn: (input: KnowledgeSourceCreate) => api.post<KnowledgeSource>("/knowledge-sources", input),
    onSuccess: useRefreshAfter("knowledge"),
  });
}

export function useUpdateKnowledgeSource() {
  return useMutation({
    mutationFn: ({ id, ...input }: KnowledgeSourceUpdate & { id: string }) =>
      api.patch<KnowledgeSource>(`/knowledge-sources/${id}`, input),
    onSuccess: useRefreshAfter("knowledge"),
  });
}

export function useDeleteKnowledgeSource() {
  return useMutation({
    mutationFn: (id: string) => api.delete(`/knowledge-sources/${id}`),
    onSuccess: useRefreshAfter("knowledge"),
  });
}

export function useTestKnowledgeSource() {
  return useMutation({
    mutationFn: ({ id, query }: { id: string; query: string }) =>
      api.post<KnowledgeTestResult>(`/knowledge-sources/${id}/test`, { query }),
  });
}

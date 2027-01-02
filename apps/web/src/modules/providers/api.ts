import { useMutation, useQuery } from "@tanstack/react-query";
import type { CheckResult } from "@crew/shared/api/common";
import type { Provider, ProviderCreate, ProviderModels, ProviderUpdate } from "@crew/shared/api/providers";
import { api } from "@/lib/api";
import { providerKeys, useRefreshAfter } from "@/lib/query-keys";

/** Every signed-in role may read the list (the agent form picks from it). */
export function useProviders() {
  return useQuery({
    queryKey: providerKeys.list,
    queryFn: () => api.get<{ items: Provider[] }>("/providers").then((data) => data.items),
  });
}

/** Models the provider offers; may fail (e.g. a wrong key), then people type a model name. */
export function useProviderModels(id: string | null | undefined) {
  return useQuery({
    queryKey: providerKeys.models(id ?? ""),
    queryFn: () => api.get<ProviderModels>(`/providers/${id}/models`).then((data) => data.models),
    enabled: Boolean(id),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useCreateProvider() {
  return useMutation({
    mutationFn: (input: ProviderCreate) => api.post<Provider>("/providers", input),
    onSuccess: useRefreshAfter("providers"),
  });
}

export function useUpdateProvider() {
  return useMutation({
    mutationFn: ({ id, ...input }: ProviderUpdate & { id: string }) =>
      api.patch<Provider>(`/providers/${id}`, input),
    onSuccess: useRefreshAfter("providers"),
  });
}

export function useDeleteProvider() {
  return useMutation({
    mutationFn: (id: string) => api.delete(`/providers/${id}`),
    onSuccess: useRefreshAfter("providers"),
  });
}

export function useTestProvider() {
  return useMutation({
    mutationFn: ({ id, model }: { id: string; model: string }) =>
      api.post<CheckResult>(`/providers/${id}/test`, { model }),
  });
}

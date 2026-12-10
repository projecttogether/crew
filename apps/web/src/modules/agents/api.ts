import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Agent,
  AgentInput,
  AgentTest,
  AgentTestInput,
  AgentUpdate,
  PreviewInput,
  PreviewResult,
  TestRun,
  TestRunDetail,
  TestRunList,
  TestSchedule,
} from "@crew/shared/api/agents";
import type { RepositoryStatusList } from "@crew/shared/api/github";
import { api } from "@/lib/api";
import { slackKeys } from "@/modules/slack/api";
import { providerKeys } from "@/modules/providers/api";
import { knowledgeKeys } from "@/modules/knowledge/api";

export const agentKeys = {
  all: ["agents"] as const,
  list: ["agents", "list"] as const,
  detail: (id: string) => ["agents", "detail", id] as const,
  tests: (id: string) => ["agents", "tests", id] as const,
  runs: (id: string) => ["agents", "test-runs", id] as const,
  run: (id: string, runId: string) => ["agents", "test-runs", id, runId] as const,
  repositories: (id: string) => ["agents", "repositories", id] as const,
};

export function useAgents() {
  return useQuery({
    queryKey: agentKeys.list,
    queryFn: () => api.get<{ items: Agent[] }>("/agents").then((data) => data.items),
  });
}

export const agentQuery = (id: string) => ({
  queryKey: agentKeys.detail(id),
  queryFn: () => api.get<Agent>(`/agents/${id}`),
});

export function useAgent(id: string) {
  return useQuery(agentQuery(id));
}

/** A Product Owner's repositories as the server reads them, the product repository first (the first call may download them). */
export function useAgentRepositories(id: string, enabled: boolean) {
  return useQuery({
    queryKey: agentKeys.repositories(id),
    queryFn: () => api.get<RepositoryStatusList>(`/agents/${id}/repositories`).then((data) => data.items),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** Agents change channel assignments, provider and knowledge source usage counts, and the setup status. */
function useInvalidateAgents() {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: agentKeys.all }),
      client.invalidateQueries({ queryKey: slackKeys.channels }),
      client.invalidateQueries({ queryKey: providerKeys.list }),
      client.invalidateQueries({ queryKey: knowledgeKeys.list }),
      client.invalidateQueries({ queryKey: ["status"] }),
    ]);
}

export function useCreateAgent() {
  const invalidate = useInvalidateAgents();
  return useMutation({
    mutationFn: (input: AgentInput) => api.post<Agent>("/agents", input),
    onSuccess: invalidate,
  });
}

export function useUpdateAgent() {
  const client = useQueryClient();
  const invalidate = useInvalidateAgents();
  return useMutation({
    mutationFn: ({ id, ...input }: AgentUpdate & { id: string }) => api.put<Agent>(`/agents/${id}`, input),
    onSuccess: (agent) => {
      client.setQueryData(agentKeys.detail(agent.id), agent);
      return invalidate();
    },
  });
}

export function useDeleteAgent() {
  const invalidate = useInvalidateAgents();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/agents/${id}`),
    onSuccess: invalidate,
  });
}

/** Asks an agent a test question; a new agent (no id yet) is tested from its draft alone. */
export function usePreview(agentId: string | null) {
  return useMutation({
    mutationFn: (input: PreviewInput) =>
      api.post<PreviewResult>(agentId ? `/agents/${agentId}/preview` : "/agents/preview", input),
  });
}

export function useAgentTests(agentId: string) {
  return useQuery({
    queryKey: agentKeys.tests(agentId),
    queryFn: () => api.get<{ items: AgentTest[] }>(`/agents/${agentId}/tests`).then((data) => data.items),
  });
}

export function useSaveAgentTest(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: AgentTestInput & { id?: string }) =>
      id
        ? api.put<AgentTest>(`/agents/${agentId}/tests/${id}`, input)
        : api.post<AgentTest>(`/agents/${agentId}/tests`, input),
    onSuccess: () => client.invalidateQueries({ queryKey: agentKeys.tests(agentId) }),
  });
}

export function useDeleteAgentTest(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/agents/${agentId}/tests/${id}`),
    onSuccess: () => client.invalidateQueries({ queryKey: agentKeys.tests(agentId) }),
  });
}

export function useRunAgentTest(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (testId: string) => api.post<AgentTest>(`/agents/${agentId}/tests/${testId}/run`, {}),
    onSuccess: () => client.invalidateQueries({ queryKey: agentKeys.tests(agentId) }),
  });
}

/**
 * The agent's test runs, newest first: checked every two seconds while one
 * runs, and every minute otherwise (scheduled and command line runs).
 */
export function useTestRuns(agentId: string) {
  return useQuery({
    queryKey: agentKeys.runs(agentId),
    queryFn: () => api.get<TestRunList>(`/agents/${agentId}/test-runs`),
    refetchInterval: (query) => (query.state.data?.items[0]?.status === "running" ? 2000 : 60_000),
  });
}

/** "Run all": starts a run in the background. */
export function useStartTestRun(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<TestRun>(`/agents/${agentId}/test-runs`, {}),
    onSuccess: () => client.invalidateQueries({ queryKey: agentKeys.runs(agentId) }),
  });
}

/** A run with each test's verdict and the changes since the run before. */
export function useTestRun(agentId: string, runId: string | null) {
  return useQuery({
    queryKey: agentKeys.run(agentId, runId ?? ""),
    queryFn: () => api.get<TestRunDetail>(`/agents/${agentId}/test-runs/${runId}`),
    enabled: runId !== null,
    refetchInterval: (query) => (query.state.data?.status === "running" ? 2000 : false),
  });
}

export function useSetTestSchedule(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (schedule: TestSchedule) =>
      api.put<{ schedule: TestSchedule }>(`/agents/${agentId}/test-schedule`, { schedule }),
    onSuccess: () => client.invalidateQueries({ queryKey: agentKeys.runs(agentId) }),
  });
}

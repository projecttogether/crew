import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "@/lib/query";
import { stubFetch } from "@/test-utils";
import { useAgentRepositories } from "@/modules/agents/api";
import { useUpdateGithub } from "./api";

const ID = "7d9f3c56-63c4-4a3e-9d1b-4f7f6e2f9a10";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("reads the agents' repositories again after the GitHub App is saved", async () => {
  const fetch = stubFetch({ body: { items: [] } }, { body: {} }, { body: { items: [] } });
  const page = renderHook(() => useAgentRepositories(ID, true), { wrapper });
  await waitFor(() => expect(page.result.current.isSuccess).toBe(true));
  const save = renderHook(() => useUpdateGithub(), { wrapper }).result;
  await act(() => save.current.mutateAsync({ appId: "1234" }));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    `/api/v1/agents/${ID}/repositories`,
    "/api/v1/github",
    `/api/v1/agents/${ID}/repositories`,
  ]);
});

import { useQuery } from "@tanstack/react-query";
import type { Status } from "@crew/shared/api/status";
import { api } from "@/lib/api";
import { statusKey } from "@/lib/query-keys";

export const statusQuery = {
  queryKey: statusKey,
  queryFn: () => api.get<Status>("/status"),
};

/** The bot's state, the setup checklist and the counts of the last 24 hours; refreshes every 30 seconds. */
export function useStatus() {
  return useQuery({ ...statusQuery, refetchInterval: 30_000 });
}

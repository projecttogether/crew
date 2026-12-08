import type { RetrievedSource } from "@crew/shared/api/agents";
import { searchSource, SearchError, type SourceConnection } from "../knowledge/search-api";
import { logger } from "../logger";

/** Passages given to the model at most, over all sources and queries. */
const MAX_SOURCES = 12;

/** Runs every query against every source and merges the passages, best ranks first. */
export async function searchKnowledge(
  sources: SourceConnection[],
  queries: string[],
): Promise<RetrievedSource[]> {
  if (sources.length === 0) return [];
  const tasks = sources.flatMap((source) => queries.map((query) => ({ source, query })));
  const settled = await Promise.allSettled(tasks.map(({ source, query }) => searchSource(source, query)));
  const lists: { source: SourceConnection; results: Awaited<ReturnType<typeof searchSource>> }[] = [];
  const failures: string[] = [];
  settled.forEach((result, index) => {
    const task = tasks[index]!;
    if (result.status === "fulfilled") lists.push({ source: task.source, results: result.value });
    else {
      const message = result.reason instanceof SearchError ? result.reason.message : "Search failed";
      failures.push(`${task.source.name}: ${message}`);
    }
  });
  if (lists.length === 0) throw new SearchError([...new Set(failures)].join("; "));
  if (failures.length > 0) logger.warn({ failures: failures.length }, "some knowledge searches failed");
  const merged: RetrievedSource[] = [];
  const seen = new Set<string>();
  const longest = Math.max(...lists.map((list) => list.results.length));
  for (let rank = 0; rank < longest && merged.length < MAX_SOURCES; rank += 1) {
    for (const list of lists) {
      const result = list.results[rank];
      if (!result) continue;
      const key = `${result.url ?? result.title}\n${result.text.slice(0, 200)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ref: `S${merged.length + 1}`, knowledgeSourceName: list.source.name, ...result });
      if (merged.length >= MAX_SOURCES) break;
    }
  }
  return merged;
}

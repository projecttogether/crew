import { useState } from "react";
import { ChevronDown, ChevronRight, CircleCheck, CircleX } from "lucide-react";
import type { TestRun, TestRunItem } from "@crew/shared/api/agents";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useT } from "@/i18n";
import { useFormatter } from "@/lib/format";
import { useTestRun, useTestRuns } from "./api";
import { messages } from "./messages";

const percent = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 100));

/** The run's result: passed of total, or how far it got. */
function RunResult({ run }: { run: TestRun }) {
  const t = useT(messages);
  if (run.status === "running") {
    return (
      <span className="inline-flex items-center gap-2">
        <Spinner />
        {t("runProgress", { done: run.done, total: run.total })}
      </span>
    );
  }
  if (run.status !== "done") {
    return (
      <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30">
        {t(`runStatus_${run.status}`)}
      </Badge>
    );
  }
  return (
    <span>
      {t("runPassed", { passed: run.passed, total: run.total, percent: percent(run.passed, run.total) })}
    </span>
  );
}

/** Passed tests compared with the finished run before. */
function Change({ run }: { run: TestRun }) {
  if (run.status !== "done" || run.previousPassed === null)
    return <span className="text-muted-foreground">–</span>;
  const difference = run.passed - run.previousPassed;
  if (difference === 0) return <span className="text-muted-foreground">±0</span>;
  return (
    <span className={difference > 0 ? "text-success" : "text-destructive"}>
      {difference > 0 ? `+${difference}` : `−${Math.abs(difference)}`}
    </span>
  );
}

function ItemList({ items, title }: { items: TestRunItem[]; title?: string }) {
  if (items.length === 0) return null;
  return (
    <div className="grid gap-2">
      {title ? <h4 className="text-sm font-medium">{title}</h4> : null}
      <ul className="grid gap-2">
        {items.map((item) => (
          <li key={item.testId} className="flex items-start gap-2 text-sm">
            {item.passed ? (
              <CircleCheck className="text-success mt-0.5 size-4 shrink-0" aria-hidden />
            ) : (
              <CircleX className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 break-words" data-sensitive>
              {item.question}
              {item.failure ? <span className="text-muted-foreground block">{item.failure}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One run in detail: what changed since the run before, and what failed. */
function RunDetail({ agentId, runId }: { agentId: string; runId: string }) {
  const t = useT(messages);
  const format = useFormatter();
  const run = useTestRun(agentId, runId);
  if (run.isLoading) return <LoadingState />;
  if (run.isError || !run.data) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  const detail = run.data;
  const failing = detail.changes.filter((item) => !item.passed);
  const passing = detail.changes.filter((item) => item.passed);
  const failed = detail.results.filter((item) => !item.passed);
  return (
    <div className="grid gap-4 py-2">
      <p className="text-muted-foreground text-sm">
        {[
          detail.model ? t("runModel", { model: detail.model }) : null,
          t("runTokens", {
            input: format.number(detail.inputTokens),
            output: format.number(detail.outputTokens),
          }),
          detail.expectedTotal > 0
            ? t("runExpectedPage", {
                found: detail.expectedFound,
                searched: detail.expectedSearched,
                cited: detail.expectedCited,
                total: detail.expectedTotal,
              })
            : null,
          detail.evidenceSearched > 0
            ? t("runEvidence", { found: detail.evidenceFound, searched: detail.evidenceSearched })
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {detail.error ? <p className="text-destructive text-sm">{detail.error}</p> : null}
      {detail.status === "done" ? (
        detail.previous ? (
          <p className="text-sm">
            {detail.changes.length === 0
              ? t("runSame", { when: format.dateTime(detail.previous.startedAt) })
              : t("runCompared", {
                  when: format.dateTime(detail.previous.startedAt),
                  failing: failing.length,
                  passing: passing.length,
                })}
          </p>
        ) : (
          <p className="text-muted-foreground text-sm">{t("runFirst")}</p>
        )
      ) : null}
      <ItemList items={failing} title={t("runNewlyFailing")} />
      <ItemList items={passing} title={t("runNewlyPassing")} />
      {failed.length > 0 ? (
        <details className="text-sm">
          <summary className="text-muted-foreground cursor-pointer">
            {t("runAllFailed", { count: failed.length })}
          </summary>
          <div className="mt-3">
            <ItemList items={failed} />
          </div>
        </details>
      ) : null}
    </div>
  );
}

/** Every run of the saved tests, newest first, to compare them over time. */
export function TestRuns({ agentId }: { agentId: string }) {
  const t = useT(messages);
  const format = useFormatter();
  const runs = useTestRuns(agentId);
  const [open, setOpen] = useState<string | null>(null);
  const items = runs.data?.items ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("testRuns")}</h2>
        </CardTitle>
        <CardDescription>{t("testRunsHint")}</CardDescription>
      </CardHeader>
      <CardContent>
        {runs.isLoading ? (
          <LoadingState />
        ) : runs.isError ? (
          <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState title={t("noRuns")} description={t("noRunsText")} />
        ) : (
          <Table scrollLabel={t("testRuns")}>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>{t("runStarted")}</TableHead>
                <TableHead>{t("runTrigger")}</TableHead>
                <TableHead>{t("runResultColumn")}</TableHead>
                <TableHead>{t("runChange")}</TableHead>
                <TableHead>{t("runPage")}</TableHead>
                <TableHead>{t("runEvidenceColumn")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((run) => {
                const expanded = open === run.id;
                return [
                  <TableRow key={run.id}>
                    <TableCell>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-expanded={expanded}
                        aria-label={t("runDetails")}
                        onClick={() => setOpen(expanded ? null : run.id)}
                      >
                        {expanded ? <ChevronDown /> : <ChevronRight />}
                      </Button>
                    </TableCell>
                    <TableCell className="whitespace-nowrap" title={format.dateTime(run.startedAt)}>
                      {format.dateTime(run.startedAt)}
                    </TableCell>
                    <TableCell>{t(`runTrigger_${run.trigger}`)}</TableCell>
                    <TableCell>
                      <RunResult run={run} />
                    </TableCell>
                    <TableCell>
                      <Change run={run} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {run.status === "done" && run.expectedTotal > 0
                        ? t("runPageShort", {
                            found: percent(run.expectedFound, run.expectedSearched),
                            cited: percent(run.expectedCited, run.expectedTotal),
                          })
                        : "–"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {run.status === "done" && run.evidenceSearched > 0
                        ? t("runEvidenceShort", { found: percent(run.evidenceFound, run.evidenceSearched) })
                        : "–"}
                    </TableCell>
                  </TableRow>,
                  expanded ? (
                    <TableRow key={`${run.id}-detail`} className="hover:bg-transparent">
                      <TableCell />
                      <TableCell colSpan={6} className="whitespace-normal">
                        <RunDetail agentId={agentId} runId={run.id} />
                      </TableCell>
                    </TableRow>
                  ) : null,
                ];
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

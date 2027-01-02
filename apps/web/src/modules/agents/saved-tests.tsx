import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Controller, useForm, useWatch } from "react-hook-form";
import { CircleCheck, CircleX, MoreHorizontal, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import {
  agentTestInputSchema,
  mustSaySchema,
  testExpectationsFor,
  TEST_SCHEDULES,
  type AgentRole,
  type AgentTest,
  type AgentTestInput,
  type TestSchedule,
} from "@crew/shared/api/agents";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/states";
import { OutcomeBadge } from "@/components/status-badges";
import { useLocale, useT } from "@/i18n";
import { common } from "@/i18n/common";
import { errorMessage } from "@/lib/api";
import { useFormatter } from "@/lib/format";
import { agentKeys } from "@/lib/query-keys";
import { applyServerErrors, firstMessage, useSchemaResolver } from "@/lib/validation";
import {
  useAgentTests,
  useDeleteAgentTest,
  useRunAgentTest,
  useSaveAgentTest,
  useSetTestSchedule,
  useStartTestRun,
  useTestRuns,
} from "./api";
import { messages } from "./messages";

type TestFormValues = {
  question: string;
  expectation: AgentTest["expectation"];
  expectedUrl: string;
  /** One phrase per line. */
  mustSay: string;
  evidence: string;
  headline: string;
  mentioned: boolean;
};

/** The test input, with the phrases as lines of text. */
const testFormSchema = agentTestInputSchema.extend({
  mustSay: z
    .string()
    .transform((text) =>
      text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    )
    .pipe(mustSaySchema),
});

/** Adds or edits a saved test: a question and the expected behavior. */
export function TestDialog(props: {
  agentId: string;
  /** The saved agent's role: which expectations fit. */
  role: AgentRole;
  test?: AgentTest;
  initial?: AgentTestInput;
  onClose: () => void;
}) {
  const t = useT(messages);
  const tc = useT(common);
  const locale = useLocale();
  const id = useId();
  const save = useSaveAgentTest(props.agentId);
  const source = props.test ?? props.initial;
  const resolver = useSchemaResolver<TestFormValues, AgentTestInput>(testFormSchema);
  const form = useForm<TestFormValues, unknown, AgentTestInput>({
    resolver,
    defaultValues: {
      question: source?.question ?? "",
      expectation: source?.expectation ?? "answer",
      expectedUrl: source?.expectedUrl ?? "",
      mustSay: (source?.mustSay ?? []).join("\n"),
      evidence: source?.evidence ?? "",
      headline: source?.headline ?? "",
      mentioned: source?.mentioned ?? false,
    },
  });
  const expectation = useWatch({ control: form.control, name: "expectation" });
  const { errors, isSubmitting } = form.formState;

  const submit = form.handleSubmit(async (input) => {
    try {
      const answer = input.expectation === "answer";
      await save.mutateAsync({
        ...input,
        expectedUrl: answer ? input.expectedUrl : null,
        mustSay: answer ? input.mustSay : [],
        evidence: answer ? input.evidence : null,
        id: props.test?.id,
      });
      toast.success(t("testSaved"));
      props.onClose();
    } catch (error) {
      applyServerErrors(form, error, locale);
      toast.error(errorMessage(error));
    }
  });

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form className="grid gap-5" onSubmit={(event) => void submit(event)} noValidate>
          <DialogHeader>
            <DialogTitle>{props.test ? t("editTest") : t("newTest")}</DialogTitle>
            <DialogDescription>{t("savedTestsHint")}</DialogDescription>
          </DialogHeader>
          <Field data-invalid={errors.question ? true : undefined}>
            <FieldLabel htmlFor={`${id}-question`}>{t("question")}</FieldLabel>
            <Textarea
              id={`${id}-question`}
              rows={3}
              maxLength={4000}
              aria-invalid={errors.question ? true : undefined}
              data-sensitive
              {...form.register("question")}
            />
            <FieldError errors={[errors.question]} />
          </Field>
          <Field data-invalid={errors.headline ? true : undefined}>
            <FieldLabel htmlFor={`${id}-headline`}>
              {t("testHeadline")}{" "}
              <span className="text-muted-foreground font-normal">({tc("optional")})</span>
            </FieldLabel>
            <Textarea
              id={`${id}-headline`}
              rows={2}
              maxLength={4000}
              aria-invalid={errors.headline ? true : undefined}
              aria-describedby={`${id}-headline-hint`}
              data-sensitive
              {...form.register("headline")}
            />
            <FieldDescription id={`${id}-headline-hint`}>{t("testHeadlineHint")}</FieldDescription>
            <FieldError errors={[errors.headline]} />
          </Field>
          <Controller
            control={form.control}
            name="mentioned"
            render={({ field }) => (
              <Field orientation="horizontal">
                <Checkbox
                  id={`${id}-mentioned`}
                  checked={field.value}
                  onCheckedChange={(checked) => field.onChange(checked === true)}
                />
                <FieldLabel htmlFor={`${id}-mentioned`} className="font-normal">
                  {t("testMentioned")}
                </FieldLabel>
              </Field>
            )}
          />
          <Controller
            control={form.control}
            name="expectation"
            render={({ field }) => (
              <FieldSet className="gap-3">
                <FieldLegend variant="label" className="mb-1">
                  {t("expectation")}
                </FieldLegend>
                <RadioGroup value={field.value} onValueChange={field.onChange}>
                  {testExpectationsFor(props.role).map((value) => (
                    <Field key={value} orientation="horizontal">
                      <RadioGroupItem value={value} id={`${id}-expect-${value}`} />
                      <FieldContent>
                        <FieldLabel htmlFor={`${id}-expect-${value}`}>{t(`expectation_${value}`)}</FieldLabel>
                        <FieldDescription>{t(`expectationHint_${value}`)}</FieldDescription>
                      </FieldContent>
                    </Field>
                  ))}
                </RadioGroup>
              </FieldSet>
            )}
          />
          {expectation === "answer" ? (
            <Field data-invalid={errors.expectedUrl ? true : undefined}>
              <FieldLabel htmlFor={`${id}-url`}>
                {t("expectedUrl")}{" "}
                <span className="text-muted-foreground font-normal">({tc("optional")})</span>
              </FieldLabel>
              <Input
                id={`${id}-url`}
                type="url"
                inputMode="url"
                maxLength={1000}
                spellCheck={false}
                placeholder="https://wiki.example.org/page"
                aria-invalid={errors.expectedUrl ? true : undefined}
                aria-describedby={`${id}-url-hint`}
                data-sensitive
                {...form.register("expectedUrl")}
              />
              <FieldDescription id={`${id}-url-hint`}>{t("expectedUrlHint")}</FieldDescription>
              <FieldError errors={[errors.expectedUrl]} />
            </Field>
          ) : null}
          {expectation === "answer" ? (
            <Field data-invalid={errors.mustSay ? true : undefined}>
              <FieldLabel htmlFor={`${id}-must-say`}>
                {t("mustSay")} <span className="text-muted-foreground font-normal">({tc("optional")})</span>
              </FieldLabel>
              <Textarea
                id={`${id}-must-say`}
                rows={2}
                aria-invalid={errors.mustSay ? true : undefined}
                aria-describedby={`${id}-must-say-hint`}
                data-sensitive
                {...form.register("mustSay")}
              />
              <FieldDescription id={`${id}-must-say-hint`}>{t("mustSayHint")}</FieldDescription>
              {/* A phrase's error is under its index. */}
              <FieldError errors={[{ message: firstMessage(errors.mustSay) }]} />
            </Field>
          ) : null}
          {expectation === "answer" ? (
            <Field data-invalid={errors.evidence ? true : undefined}>
              <FieldLabel htmlFor={`${id}-evidence`}>
                {t("evidence")} <span className="text-muted-foreground font-normal">({tc("optional")})</span>
              </FieldLabel>
              <Textarea
                id={`${id}-evidence`}
                rows={2}
                maxLength={2000}
                aria-invalid={errors.evidence ? true : undefined}
                aria-describedby={`${id}-evidence-hint`}
                data-sensitive
                {...form.register("evidence")}
              />
              <FieldDescription id={`${id}-evidence-hint`}>{t("evidenceHint")}</FieldDescription>
              <FieldError errors={[errors.evidence]} />
            </Field>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={props.onClose}>
              {tc("cancel")}
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? <Spinner /> : null}
              {tc("save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Should answer", with the expected page and the phrases. */
function expectAnswer(
  t: (key: keyof typeof messages.en, params?: Record<string, string | number>) => string,
  test: AgentTest,
): string {
  const phrases = test.mustSay.map((phrase) => `“${phrase}”`).join(", ");
  if (test.expectedUrl && phrases) return t("expectAnswerUrlOrSay", { url: test.expectedUrl, phrases });
  if (test.expectedUrl) return t("expectAnswerUrl", { url: test.expectedUrl });
  if (phrases) return t("expectAnswerSay", { phrases });
  return t("expectAnswer");
}

function ResultBadge({ test }: { test: AgentTest }) {
  const t = useT(messages);
  if (test.lastPassed === null) return <Badge variant="secondary">{t("notRun")}</Badge>;
  return test.lastPassed ? (
    <Badge variant="outline" className="bg-success/15 text-success border-success/30">
      <CircleCheck aria-hidden />
      {t("passed")}
    </Badge>
  ) : (
    <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30">
      <CircleX aria-hidden />
      {t("failed")}
    </Badge>
  );
}

function TestRow(props: {
  agentId: string;
  test: AgentTest;
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const t = useT(messages);
  const tc = useT(common);
  const format = useFormatter();
  const runOne = useRunAgentTest(props.agentId);
  const { test } = props;

  const run = async () => {
    try {
      const result = await runOne.mutateAsync(test.id);
      if (result.lastPassed) toast.success(t("testRan"));
      else toast.warning(result.lastFailure ?? t("testFailed"));
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <li className="grid gap-2 rounded-md border p-3">
      {test.headline ? (
        <p className="text-muted-foreground text-xs break-words" data-sensitive>
          {t("underHeadline", { headline: test.headline })}
        </p>
      ) : null}
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-sm font-medium break-words whitespace-pre-wrap" data-sensitive>
          {test.question}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={props.busy || runOne.isPending}
          onClick={() => void run()}
        >
          {runOne.isPending ? <Spinner /> : <Play />}
          {t("runTest")}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon" className="size-8" aria-label={t("actionsFor")}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={props.onEdit}>
              <Pencil />
              {tc("edit")}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={props.onDelete}>
              <Trash2 />
              {tc("delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {/* The expected page and phrases are the organization's content. */}
      <p
        className="text-muted-foreground text-sm break-words"
        data-sensitive={
          test.expectation === "answer" && (test.expectedUrl || test.mustSay.length) ? true : undefined
        }
      >
        {test.expectation === "silent"
          ? t("expectSilent")
          : test.expectation === "headline"
            ? t("expectHeadline")
            : test.expectation === "handoff"
              ? t("expectHandoff")
              : test.expectation === "note"
                ? t("expectNote")
                : test.expectation === "draft"
                  ? t("expectDraft")
                  : expectAnswer(t, test)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <ResultBadge test={test} />
        {test.lastOutcome ? <OutcomeBadge outcome={test.lastOutcome} /> : null}
        {test.lastRunAt ? (
          <span className="text-muted-foreground text-xs" title={format.dateTime(test.lastRunAt)}>
            {t("lastRun", { when: format.relative(test.lastRunAt) })}
          </span>
        ) : null}
      </div>
      {test.lastFailure ? (
        <p className="text-destructive text-sm" data-sensitive>
          {test.lastFailure}
        </p>
      ) : null}
      {test.lastAnswer ? (
        <details className="text-sm">
          <summary className="text-muted-foreground cursor-pointer">{t("lastAnswer")}</summary>
          <p className="bg-muted mt-2 rounded-md p-3 whitespace-pre-wrap" data-sensitive>
            {test.lastAnswer}
          </p>
        </details>
      ) : null}
    </li>
  );
}

/** How often the bot runs the saved tests by itself; saved at once. */
function ScheduleSelect(props: { agentId: string; schedule: TestSchedule | undefined }) {
  const t = useT(messages);
  const id = useId();
  const save = useSetTestSchedule(props.agentId);
  return (
    <Field orientation="horizontal" className="w-auto items-center">
      <FieldLabel htmlFor={id} className="font-normal whitespace-nowrap">
        {t("schedule")}
      </FieldLabel>
      <Select
        value={props.schedule}
        disabled={props.schedule === undefined || save.isPending}
        onValueChange={(value) =>
          save.mutate(value as TestSchedule, {
            onSuccess: () => toast.success(t("scheduleSaved")),
            onError: (error) => toast.error(errorMessage(error)),
          })
        }
      >
        <SelectTrigger id={id} size="sm" className="w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TEST_SCHEDULES.map((value) => (
            <SelectItem key={value} value={value}>
              {t(`schedule_${value}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** The agent's saved tests, run all at once against the saved agent, in the background. */
export function SavedTests(props: {
  agentId: string;
  dirty: boolean;
  onAdd: () => void;
  onEdit: (test: AgentTest) => void;
}) {
  const t = useT(messages);
  const tc = useT(common);
  const client = useQueryClient();
  const tests = useAgentTests(props.agentId);
  const runs = useTestRuns(props.agentId);
  const start = useStartTestRun(props.agentId);
  const remove = useDeleteAgentTest(props.agentId);
  const [deleting, setDeleting] = useState<AgentTest | null>(null);
  const latest = runs.data?.items[0];
  const running = latest?.status === "running";

  // A finished run not seen before (also one started by the schedule or the
  // command line, and one that finished while the page loaded) may have changed
  // the tests' results; the outcome is shown for a run started here or seen going.
  const watched = useRef<string | null>(null);
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!latest) return;
    const key = `${latest.id} ${latest.status}`;
    const before = seen.current;
    seen.current = key;
    if (latest.status === "running") {
      watched.current = latest.id;
      return;
    }
    if (before !== key) {
      // Cancelled first: a first load still on its way may hold the results from before the run.
      const tests = { queryKey: agentKeys.tests(props.agentId), exact: true };
      void client.cancelQueries(tests).then(() => client.invalidateQueries(tests));
    }
    if (watched.current !== latest.id) return;
    watched.current = null;
    if (latest.status !== "done") toast.error(latest.error ?? t("runInterrupted"));
    else {
      const text = t("runResult", { passed: latest.passed, failed: latest.total - latest.passed });
      if (latest.passed < latest.total) toast.warning(text);
      else toast.success(text);
    }
  }, [latest, client, props.agentId, t]);

  const runAll = async () => {
    try {
      // A short run can finish before the list shows it running.
      watched.current = (await start.mutateAsync()).id;
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{t("savedTests")}</h2>
        </CardTitle>
        <CardDescription>{t("savedTestsHint")}</CardDescription>
        <CardAction className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={props.onAdd}>
            <Plus />
            {t("addTest")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={start.isPending || running || !tests.data?.length}
            onClick={() => void runAll()}
          >
            {start.isPending || running ? <Spinner /> : <Play />}
            {running ? t("runningCount", { done: latest.done, total: latest.total }) : t("runAll")}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <ScheduleSelect agentId={props.agentId} schedule={runs.data?.schedule} />
          <p className="text-muted-foreground text-sm">{t("scheduleHint")}</p>
        </div>
        {props.dirty ? (
          <Alert>
            <AlertDescription>{t("savedTestsDirty")}</AlertDescription>
          </Alert>
        ) : null}
        {tests.isLoading ? (
          <LoadingState />
        ) : tests.isError ? (
          <ErrorState error={tests.error} onRetry={() => void tests.refetch()} />
        ) : !tests.data?.length ? (
          <EmptyState title={t("noTests")} description={t("noTestsText")} />
        ) : (
          <ul className="grid gap-3">
            {tests.data.map((test) => (
              <TestRow
                key={test.id}
                agentId={props.agentId}
                test={test}
                busy={running}
                onEdit={() => props.onEdit(test)}
                onDelete={() => setDeleting(test)}
              />
            ))}
          </ul>
        )}
      </CardContent>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t("deleteTest")}
        description={deleting?.question}
        destructive
        confirmLabel={tc("delete")}
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await remove.mutateAsync(deleting.id);
            toast.success(t("testDeleted"));
          } catch (error) {
            toast.error(errorMessage(error));
            throw error;
          }
        }}
      />
    </Card>
  );
}

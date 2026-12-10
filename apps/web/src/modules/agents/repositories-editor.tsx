import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Controller, useFormState, type UseFormReturn } from "react-hook-form";
import {
  ArrowUpToLine,
  CircleCheck,
  CircleDashed,
  Ellipsis,
  ExternalLink,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  contextFileSchema,
  githubRepositorySchema,
  MAX_ADDITIONAL_REPOSITORIES,
  MAX_CONTEXT_FILES,
  sameRepository,
  type Agent,
  type AgentInput,
} from "@crew/shared/api/agents";
import type { RepositoryStatus } from "@crew/shared/api/github";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/components/ui/utils";
import { useLocale, useT } from "@/i18n";
import { useFormatter } from "@/lib/format";
import { translateMessage } from "@/lib/validation";
import { useAgentRepositories } from "./api";
import type { AgentFormValues, RepositoryFormValue } from "./form";
import { messages } from "./messages";

type AgentForm = UseFormReturn<AgentFormValues, unknown, AgentInput>;

/** The saved agent's repositories with their context files, the product repository first. */
function savedRepositories(agent: Agent | null): RepositoryFormValue[] {
  if (agent?.role !== "product_owner" || !agent.githubRepository) return [];
  return [
    { repository: agent.githubRepository, contextFiles: agent.contextFiles },
    ...agent.additionalRepositories,
  ];
}

/**
 * A Product Owner's repositories: the product repository first (issue drafts
 * go there), then the additional ones, each with its context files. A saved
 * agent shows what the server read of each repository and which context
 * files it found.
 */
export function RepositoriesEditor(props: { form: AgentForm; agent: Agent | null }) {
  const t = useT(messages);
  const saved = savedRepositories(props.agent);
  const status = useAgentRepositories(props.agent?.id ?? "", saved.length > 0);
  const { errors } = useFormState({ control: props.form.control, name: "repositories" });
  // One key per card that moves with its repository, so what is typed in a
  // card stays with it when cards are reordered or removed.
  const keys = useRef<number[]>([]);
  const nextKey = useRef(0);

  return (
    <Controller
      control={props.form.control}
      name="repositories"
      render={({ field }) => {
        const repositories = field.value;
        while (keys.current.length < repositories.length) keys.current.push(nextKey.current++);
        keys.current.length = repositories.length;
        const update = (index: number, next: RepositoryFormValue) =>
          field.onChange(repositories.map((entry, at) => (at === index ? next : entry)));
        const remove = (index: number) => {
          keys.current = keys.current.filter((_, at) => at !== index);
          field.onChange(repositories.filter((_, at) => at !== index));
        };
        const makeProduct = (index: number) => {
          keys.current = [keys.current[index]!, ...keys.current.filter((_, at) => at !== index)];
          field.onChange([repositories[index]!, ...repositories.filter((_, at) => at !== index)]);
        };
        const contextFileCount = repositories.reduce((sum, entry) => sum + entry.contextFiles.length, 0);
        const named = repositories.filter((entry) => entry.repository.trim()).length;

        return (
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-muted-foreground text-sm" aria-live="polite">
                {t("repositoriesCount", { count: named })} ·{" "}
                {t("contextFilesCount", { count: contextFileCount })}
              </p>
              {saved.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={status.isFetching}
                  onClick={() => void status.refetch()}
                >
                  {status.isFetching ? <Spinner /> : <RefreshCw />}
                  {t("repositoryRefresh")}
                </Button>
              ) : null}
            </div>

            <ol className="grid gap-3">
              {repositories.map((entry, index) => {
                const isSaved = saved.some((item) => sameRepository(item.repository, entry.repository));
                const found = isSaved
                  ? status.data?.find((item) => sameRepository(item.repository, entry.repository))
                  : undefined;
                const savedFiles = saved.find((item) => sameRepository(item.repository, entry.repository));
                return (
                  <RepositoryCard
                    key={keys.current[index]}
                    index={index}
                    entry={entry}
                    others={repositories.filter((_, at) => at !== index).map((item) => item.repository)}
                    status={found}
                    checking={isSaved && status.isLoading}
                    statusError={isSaved && status.isError ? status.error : null}
                    saved={isSaved}
                    savedContextFiles={savedFiles?.contextFiles ?? []}
                    nameError={errors.repositories?.[index]?.repository?.message}
                    fileErrors={(
                      errors.repositories?.[index]?.contextFiles as { message?: string }[] | undefined
                    )
                      ?.map((error) => error?.message)
                      .filter((message): message is string => Boolean(message))}
                    onChange={(next) => update(index, next)}
                    onRemove={index > 0 ? () => remove(index) : null}
                    onMakeProduct={index > 0 && entry.repository.trim() ? () => makeProduct(index) : null}
                  />
                );
              })}
            </ol>

            <AddRepository
              repositories={repositories.map((entry) => entry.repository)}
              full={repositories.length - 1 >= MAX_ADDITIONAL_REPOSITORIES}
              onAdd={(repository) => field.onChange([...repositories, { repository, contextFiles: [] }])}
            />

            {saved.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t("repositorySaveFirst")}</p>
            ) : null}
          </div>
        );
      }}
    />
  );
}

function RepositoryCard(props: {
  index: number;
  entry: RepositoryFormValue;
  /** The other repositories' names, to refuse a second copy. */
  others: string[];
  status: RepositoryStatus | undefined;
  checking: boolean;
  statusError: Error | null;
  /** The name is one the saved agent has: the status belongs to it. */
  saved: boolean;
  savedContextFiles: string[];
  nameError?: string;
  fileErrors?: string[];
  onChange: (next: RepositoryFormValue) => void;
  onRemove: (() => void) | null;
  onMakeProduct: (() => void) | null;
}) {
  const t = useT(messages);
  const locale = useLocale();
  const format = useFormatter();
  const id = useId();
  const product = props.index === 0;
  const name = props.entry.repository.trim();
  // A new card starts with its name field; the form takes the name as typed, so nothing is lost on save.
  const [editing, setEditing] = useState(!name);
  const [previous, setPrevious] = useState(name);
  const [nameProblem, setNameProblem] = useState<string | null>(null);
  const showInput = editing || !name;

  const problemOf = (value: string): string | null => {
    const parsed = githubRepositorySchema.safeParse(value);
    if (!parsed.success) return translateMessage(parsed.error.issues[0]?.message ?? "", locale);
    if (props.others.some((other) => sameRepository(other, value)))
      return translateMessage("This repository is listed twice", locale);
    return null;
  };
  /** Closes the name field when the name is valid. */
  const finish = () => {
    const problem = problemOf(name);
    setNameProblem(problem);
    if (problem) return;
    props.onChange({ ...props.entry, repository: name });
    setEditing(false);
  };
  const cancel = () => {
    props.onChange({ ...props.entry, repository: previous });
    setNameProblem(null);
    setEditing(false);
  };
  const onNameKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish();
    } else if (event.key === "Escape" && previous) {
      event.preventDefault();
      cancel();
    }
  };

  const status = props.status;
  const unreadable = status?.error && !status.commit;
  const label = name || t("repositoryNew");

  return (
    <li
      aria-label={product ? `${t("repositoryProduct")}: ${label}` : label}
      className={cn(
        "bg-card grid gap-4 rounded-lg border p-4",
        product && "border-primary/60 ring-primary/15 ring-2",
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "hidden size-9 shrink-0 items-center justify-center rounded-md sm:flex",
            product ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
          )}
          aria-hidden
        >
          <FolderGit2 className="size-5" />
        </div>

        <div className="grid min-w-0 flex-1 gap-1">
          {showInput ? (
            <div className="grid gap-1.5">
              <FieldLabel htmlFor={`${id}-name`} className="sr-only">
                {t("repositoryName")}
              </FieldLabel>
              <div className="flex flex-wrap gap-2">
                <Input
                  id={`${id}-name`}
                  value={props.entry.repository}
                  autoFocus={Boolean(previous)}
                  maxLength={140}
                  placeholder="example-org/example-app"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono md:max-w-sm"
                  aria-invalid={nameProblem || props.nameError ? true : undefined}
                  aria-describedby={`${id}-name-hint`}
                  onChange={(event) => {
                    props.onChange({ ...props.entry, repository: event.target.value });
                    setNameProblem(null);
                  }}
                  onBlur={() => {
                    if (name && !problemOf(name)) finish();
                  }}
                  onKeyDown={onNameKey}
                />
                {previous ? (
                  <Button type="button" variant="ghost" onClick={cancel}>
                    {t("repositoryCancel")}
                  </Button>
                ) : null}
              </div>
              <FieldDescription id={`${id}-name-hint`}>{t("repositoryNameHint")}</FieldDescription>
              {nameProblem ? (
                <FieldError>{nameProblem}</FieldError>
              ) : props.nameError ? (
                <FieldError>{props.nameError}</FieldError>
              ) : null}
            </div>
          ) : (
            <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <a
                href={`https://github.com/${name}`}
                target="_blank"
                rel="noreferrer noopener"
                className="group inline-flex min-w-0 items-center gap-1.5 font-mono text-sm font-semibold underline-offset-4 hover:underline"
                aria-label={t("repositoryOpen", { repository: name })}
              >
                <span className="break-all">{name}</span>
                <ExternalLink className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
              </a>
              {product ? (
                <Badge className="gap-1" title={t("repositoryProductHint")}>
                  <Star aria-hidden className="fill-current" />
                  {t("repositoryProduct")}
                </Badge>
              ) : (
                <Badge variant="outline">{t("repositoryAdditional")}</Badge>
              )}
              <span className="sm:ml-auto">
                <AccessBadge
                  status={status}
                  saved={props.saved}
                  checking={props.checking}
                  unreadable={!!unreadable}
                />
              </span>
            </div>
          )}
          {product && !showInput ? (
            <p className="text-muted-foreground text-xs">{t("repositoryProductHint")}</p>
          ) : null}
          {!showInput ? (
            <RepositoryMeta
              name={name}
              status={status}
              saved={props.saved}
              checking={props.checking}
              format={format}
            />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {name ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label={t("repositoryActions", { repository: label })}
                >
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={() => {
                    setPrevious(name);
                    setEditing(true);
                  }}
                >
                  <Pencil />
                  {t("repositoryEdit")}
                </DropdownMenuItem>
                {props.onMakeProduct ? (
                  <DropdownMenuItem onSelect={props.onMakeProduct}>
                    <ArrowUpToLine />
                    {t("repositoryMakeProduct")}
                  </DropdownMenuItem>
                ) : null}
                {props.onRemove ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={props.onRemove}>
                      <Trash2 />
                      {t("repositoryRemove")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : props.onRemove ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={t("repositoryRemove")}
              onClick={props.onRemove}
            >
              <X />
            </Button>
          ) : null}
        </div>
      </div>

      {status?.error || props.statusError ? (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertDescription>{status?.error ?? props.statusError?.message}</AlertDescription>
        </Alert>
      ) : null}

      <ContextFiles
        repository={label}
        files={props.entry.contextFiles}
        status={props.saved ? status : undefined}
        savedFiles={props.savedContextFiles}
        errors={props.fileErrors}
        onChange={(contextFiles) => props.onChange({ ...props.entry, contextFiles })}
      />
    </li>
  );
}

/** Branch, commit, files and download time of what the server read. */
function RepositoryMeta(props: {
  name: string;
  status: RepositoryStatus | undefined;
  saved: boolean;
  checking: boolean;
  format: ReturnType<typeof useFormatter>;
}) {
  const t = useT(messages);
  const { status, format } = props;
  if (!props.saved || props.checking || !status?.commit) return null;
  const parts = [
    status.files !== null
      ? t(status.truncated ? "repositoryFilesTruncated" : "repositoryFilesCount", {
          count: format.number(status.files),
        })
      : null,
    status.fetchedAt ? t("repositoryFetchedAgo", { time: format.relative(status.fetchedAt) }) : null,
  ].filter(Boolean);
  return (
    <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      <span className="inline-flex items-center gap-1 font-mono">
        <GitBranch className="size-3.5" aria-hidden />
        {status.branch}
      </span>
      <span aria-hidden>·</span>
      <a
        className="font-mono underline-offset-4 hover:underline"
        href={`https://github.com/${status.repository}/commit/${status.commit}`}
        target="_blank"
        rel="noreferrer noopener"
      >
        {status.commit.slice(0, 7)}
      </a>
      {parts.map((part) => (
        <span key={part} className="inline-flex items-center gap-2">
          <span aria-hidden>·</span>
          {part}
        </span>
      ))}
    </p>
  );
}

function AccessBadge(props: {
  status: RepositoryStatus | undefined;
  saved: boolean;
  checking: boolean;
  unreadable: boolean;
}) {
  const t = useT(messages);
  if (!props.saved) return <Badge variant="outline">{t("repositoryUnsaved")}</Badge>;
  if (props.checking)
    return (
      <Badge variant="outline">
        <Spinner className="size-3" />
        {t("repositoryChecking")}
      </Badge>
    );
  if (props.unreadable)
    return (
      <Badge variant="destructive">
        <TriangleAlert />
        {t("repositoryCantRead")}
      </Badge>
    );
  if (props.status?.access === "app")
    return (
      <Badge variant="secondary">
        <ShieldCheck />
        {t("repositoryAccess_app")}
      </Badge>
    );
  if (props.status?.access === "anonymous")
    return (
      <Badge variant="secondary">
        <Globe />
        {t("repositoryAccess_anonymous")}
      </Badge>
    );
  return null;
}

/** A repository's context files as chips, each with whether the saved snapshot holds it, and a field to add one. */
function ContextFiles(props: {
  repository: string;
  files: string[];
  status: RepositoryStatus | undefined;
  savedFiles: string[];
  errors?: string[];
  onChange: (files: string[]) => void;
}) {
  const t = useT(messages);
  const locale = useLocale();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const full = props.files.length >= MAX_CONTEXT_FILES;

  const add = () => {
    const parsed = contextFileSchema.safeParse(typed.replace(/^(\.\/)+/, ""));
    if (!parsed.success) {
      setError(translateMessage(parsed.error.issues[0]?.message ?? "", locale));
      return;
    }
    if (props.files.includes(parsed.data)) {
      setError(t("contextFileDuplicate"));
      return;
    }
    if (full) {
      setError(t("contextFileLimit", { count: MAX_CONTEXT_FILES }));
      return;
    }
    props.onChange([...props.files, parsed.data]);
    setTyped("");
    setError(null);
  };

  return (
    <div className="grid gap-2.5 border-t pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span id={`${id}-label`} className="text-sm font-medium">
          {t("contextFiles")}
          <span className="text-muted-foreground ml-1.5 font-normal tabular-nums">{props.files.length}</span>
        </span>
      </div>
      {props.files.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("contextFilesNone")}</p>
      ) : (
        <ul className="flex flex-wrap gap-2" aria-labelledby={`${id}-label`}>
          {props.files.map((path) => {
            // Only a saved path has a status: the server checked the saved list.
            const checked = props.savedFiles.includes(path)
              ? props.status?.contextFiles.find((item) => item.path === path)
              : undefined;
            const folder = path.endsWith("/");
            const files = checked?.files ?? null;
            const missing = files === 0;
            const state =
              files === null
                ? t("contextFileUnchecked")
                : missing
                  ? t("contextFileMissing")
                  : folder
                    ? t("contextFileFolder", { count: files })
                    : t("contextFileFound");
            return (
              <li
                key={path}
                title={state}
                className={cn(
                  "flex max-w-full items-center gap-1.5 rounded-md border py-1 pr-1 pl-2 text-sm",
                  missing
                    ? "border-amber-500/50 bg-amber-500/10"
                    : files !== null
                      ? "bg-muted/50"
                      : "bg-background border-dashed",
                )}
              >
                {folder ? (
                  <Folder className="text-muted-foreground size-4 shrink-0" aria-hidden />
                ) : (
                  <FileText className="text-muted-foreground size-4 shrink-0" aria-hidden />
                )}
                <span className="truncate font-mono text-xs">{path}</span>
                {missing ? (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                    <TriangleAlert className="size-3.5" aria-hidden />
                    <span className="max-sm:sr-only">{state}</span>
                  </span>
                ) : files === null ? (
                  <CircleDashed className="text-muted-foreground size-3.5 shrink-0" aria-label={state} />
                ) : (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
                    <CircleCheck className="size-3.5" aria-label={folder ? undefined : state} />
                    {folder ? <span>{files}</span> : null}
                    {folder ? <span className="sr-only">{state}</span> : null}
                  </span>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 shrink-0"
                  aria-label={t("contextFileRemove", { path })}
                  onClick={() => props.onChange(props.files.filter((item) => item !== path))}
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Input
          value={typed}
          placeholder={t("contextFilePlaceholder")}
          aria-label={t("contextFileAddLabel", { repository: props.repository })}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-hint`}
          maxLength={300}
          spellCheck={false}
          autoComplete="off"
          disabled={full}
          className="h-8 font-mono text-xs md:max-w-xs"
          onChange={(event) => {
            setTyped(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <Button type="button" variant="outline" size="sm" onClick={add} disabled={!typed.trim() || full}>
          <Plus />
          {t("contextFileAdd")}
        </Button>
      </div>
      {error ? <FieldError>{error}</FieldError> : null}
      {props.errors?.length ? <FieldError>{props.errors[0]}</FieldError> : null}
      {full ? (
        <FieldDescription id={`${id}-hint`}>
          {t("contextFileLimit", { count: MAX_CONTEXT_FILES })}
        </FieldDescription>
      ) : (
        <span id={`${id}-hint`} className="sr-only">
          {t("contextFilesHint")}
        </span>
      )}
    </div>
  );
}

/** A field that adds another repository to the list. */
function AddRepository(props: {
  repositories: string[];
  full: boolean;
  onAdd: (repository: string) => void;
}) {
  const t = useT(messages);
  const locale = useLocale();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);

  const add = () => {
    const parsed = githubRepositorySchema.safeParse(typed);
    if (!parsed.success) {
      setError(translateMessage(parsed.error.issues[0]?.message ?? "", locale));
      return;
    }
    if (props.repositories.some((repository) => sameRepository(repository, parsed.data))) {
      setError(translateMessage("This repository is listed twice", locale));
      return;
    }
    props.onAdd(parsed.data);
    setTyped("");
    setError(null);
  };

  if (props.full) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("repositoryLimit", { count: MAX_ADDITIONAL_REPOSITORIES })}
      </p>
    );
  }
  return (
    <div className="grid gap-2 rounded-lg border border-dashed p-4">
      <FieldLabel htmlFor={`${id}-add`}>{t("repositoryAdd")}</FieldLabel>
      <div className="flex flex-wrap gap-2">
        <Input
          id={`${id}-add`}
          value={typed}
          maxLength={140}
          placeholder="example-org/example-content"
          autoComplete="off"
          spellCheck={false}
          className="font-mono md:max-w-sm"
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-add-hint`}
          onChange={(event) => {
            setTyped(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <Button type="button" variant="outline" onClick={add} disabled={!typed.trim()}>
          <Plus />
          {t("repositoryAddButton")}
        </Button>
      </div>
      <FieldDescription id={`${id}-add-hint`}>{t("repositoryAddHint")}</FieldDescription>
      {error ? <FieldError>{error}</FieldError> : null}
    </div>
  );
}

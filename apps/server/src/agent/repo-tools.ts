import { z } from "zod";
import { sameRepository, type RetrievedSource } from "@crew/shared/api/agents";
import type { TokenPermissions } from "../github/app-auth";
import { GithubError, githubJson } from "../github/client";
import {
  notFoundMessage,
  repositoryAccess,
  type Access,
  type GithubRepository,
  type Snapshot,
} from "../github/snapshot";
import { repositoryName, type LoadedRepository } from "./repositories";
import { ToolInputError, type LoopTool } from "./tool-loop";

export const MAX_LISTED_FILES = 200;
export const MAX_CODE_MATCHES = 30;
const MAX_MATCH_LENGTH = 200;
export const MAX_READ_LINES = 400;
export const MAX_READ_CHARS = 40_000;
const MAX_ISSUES = 10;
const MAX_ISSUE_BODY = 500;
/** Pull requests, releases, workflow runs and deployments a list shows at most. */
export const MAX_PULL_REQUESTS = 30;
export const MAX_RELEASES = 15;
export const MAX_RUNS = 30;
export const MAX_DEPLOYMENTS = 20;
/** Deployments whose newest status a list looks up (one request each). */
const MAX_DEPLOYMENT_STATUSES = 10;
const MAX_PULL_BODY = 200;
const MAX_RELEASE_NOTES = 400;
/** What a ref keeps of its text for the test console. */
const MAX_REF_TEXT = 4_000;

/**
 * The refs of what the model read: `F1`, `F2`, … for lines of a file (a
 * permalink to the commit); `I12` for issue #12 and `P34` for pull request
 * #34 of the product repository, `owner/name#12` for one of another
 * repository; `R1`, … for releases, `W1`, … for workflow runs and `D1`, …
 * for deployments. The posted links come from the refs the answer cites,
 * never from the model's text.
 */
export class RefBook {
  readonly sources: RetrievedSource[] = [];
  private readonly byKey = new Map<string, string>();
  private readonly counters = { F: 0, R: 0, W: 0, D: 0 };

  /** `product`: the product repository, `owner/name`. */
  constructor(private readonly product: string) {}

  private add(
    key: string,
    ref: string,
    repository: string,
    source: Omit<RetrievedSource, "ref" | "knowledgeSourceName" | "section">,
  ) {
    this.byKey.set(key, ref);
    this.sources.push({
      ref,
      knowledgeSourceName: repository,
      section: null,
      ...source,
      text: source.text.length > MAX_REF_TEXT ? `${source.text.slice(0, MAX_REF_TEXT)}…` : source.text,
    });
    return ref;
  }

  private counted(
    kind: keyof RefBook["counters"],
    key: string,
    repository: string,
    source: Omit<RetrievedSource, "ref" | "knowledgeSourceName" | "section">,
  ): string {
    const known = this.byKey.get(key);
    if (known) return known;
    this.counters[kind] += 1;
    return this.add(key, `${kind}${this.counters[kind]}`, repository, source);
  }

  /** Lines `start` to `end` of a file with `total` lines. */
  fileRange(
    snapshot: Pick<Snapshot, "repository" | "commit">,
    path: string,
    start: number,
    end: number,
    total: number,
    text: string,
  ): string {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const other = sameRepository(snapshot.repository, this.product) ? "" : `${snapshot.repository}: `;
    return this.counted(
      "F",
      `F\n${snapshot.repository.toLowerCase()}\n${path}\n${start}\n${end}`,
      snapshot.repository,
      {
        title: `${other}${start === 1 && end === total ? path : `${path} (lines ${start}–${end})`}`,
        url: `https://github.com/${snapshot.repository}/blob/${snapshot.commit}/${encoded}#L${start}-L${end}`,
        text,
      },
    );
  }

  /** An issue (`I12`) or a pull request (`P12`); `owner/name#12` outside the product repository. */
  numbered(
    kind: "I" | "P",
    repository: string,
    number: number,
    title: string,
    url: string | null,
    text: string,
  ): string {
    const product = sameRepository(repository, this.product);
    const key = `#\n${repository.toLowerCase()}\n${number}`;
    const known = this.byKey.get(key);
    if (known) return known;
    return this.add(key, product ? `${kind}${number}` : `${repository}#${number}`, repository, {
      title: `${product ? "" : repository}#${number} ${title}`,
      url,
      text,
    });
  }

  issue(number: number, title: string, url: string | null, text: string, repository = this.product): string {
    return this.numbered("I", repository, number, title, url, text);
  }

  release(repository: string, tag: string, title: string, url: string | null, text: string): string {
    return this.counted("R", `R\n${repository.toLowerCase()}\n${tag}`, repository, { title, url, text });
  }

  run(repository: string, id: number, title: string, url: string | null, text: string): string {
    return this.counted("W", `W\n${repository.toLowerCase()}\n${id}`, repository, { title, url, text });
  }

  deployment(repository: string, id: number, title: string, url: string | null, text: string): string {
    return this.counted("D", `D\n${repository.toLowerCase()}\n${id}`, repository, { title, url, text });
  }
}

/** A path relative to the repository's root; "" for none. Rejects absolute paths and "..". */
export function repositoryPath(value: string | null | undefined): string {
  const path = (value ?? "").trim().replace(/^(\.\/)+/, "");
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) {
    throw new ToolInputError(
      `Use a path relative to the repository's root, without "..": ${JSON.stringify(path)}`,
    );
  }
  return path;
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(typeof input === "string" ? safeJson(input) : (input ?? {}));
  if (parsed.success) return parsed.data;
  const problem = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
  throw new ToolInputError(`Invalid input: ${problem.join("; ")}`);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * What the model asked for, as a result repeats it: with its URLs broken. An
 * answer may link the URLs in the results, so a URL the model made up (or
 * was told to, by injected text) must not come back as one it read.
 */
const echoed = (text: string) => text.replaceAll("://", ": //");

const prefixSchema = z.string().max(300).nullish();

/** The lines of a text, without the empty one after a final newline. */
export function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function inFolder(paths: string[], prefix: string): string[] {
  return prefix ? paths.filter((path) => path.startsWith(prefix)) : paths;
}

/** A time as the tools show it, e.g. "2026-12-10 06:53 UTC". */
export function shownTime(value: string | null | undefined): string {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time)
    ? "unknown time"
    : `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** A tool's `since`: a date ("2026-12-08", midnight UTC) or a date and time; null for none. */
export function sinceOf(value: string | null | undefined): Date | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  const time = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  if (Number.isNaN(time)) {
    throw new ToolInputError(
      `since: use a date like 2026-12-08 or a time like 2026-12-08T09:30:00Z, not ${JSON.stringify(text)}`,
    );
  }
  return new Date(time);
}

const after = (value: string | null | undefined, since: Date | null) =>
  since === null || (!!value && Date.parse(value) >= since.getTime());

/** A text on one line, cut to `max` characters. */
function excerpt(text: string | null | undefined, max: number): string {
  const flat = (text ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

const githubUrl = (url: unknown): string | null =>
  typeof url === "string" && url.startsWith("https://github.com/") ? url : null;

function labelNames(labels: ({ name?: string } | string)[] | undefined): string[] {
  return (labels ?? [])
    .map((label) => (typeof label === "string" ? label : (label.name ?? "")))
    .filter(Boolean);
}

const sinceSchema = z.string().max(40).nullish();
const repositorySchema = z.string().max(140).nullish();

/**
 * Reads from GitHub's API for one of the agent's repositories with a token of
 * the GitHub App that has only `permissions`. When the App's installation
 * lacks the permission, a public repository is read anonymously; failures
 * become a ToolInputError the model can report, `failure` and the reason.
 */
async function readApi<T>(
  repo: GithubRepository,
  permissions: TokenPermissions,
  path: string,
  failure: string,
): Promise<T> {
  // Set in the inner catch; read in the outer one.
  let denied = null as GithubError | null;
  try {
    let access: Access;
    try {
      access = await repositoryAccess(repo, permissions);
    } catch (error) {
      if (!(error instanceof GithubError) || error.code !== "permission") throw error;
      denied = error;
      access = { authorization: null, kind: "anonymous" };
    }
    return await githubJson<T>({ path, authorization: access.authorization }, notFoundMessage(repo, access));
  } catch (error) {
    if (error instanceof GithubError) {
      // A private repository read anonymously: 404, and 422 from the search.
      const hidden = error.code === "not_found" || error.code === "unprocessable";
      const reason = denied && hidden ? denied.message : error.message;
      throw new ToolInputError(`${failure}: ${reason}`);
    }
    throw error;
  }
}

/**
 * The read-only tools over a Product Owner's repositories: the snapshots'
 * files, and the issues, pull requests, releases, workflow runs and
 * deployments on GitHub. Only these repositories, the product repository
 * (the first) when the model names none.
 */
export function repositoryTools(repositories: LoadedRepository[], refs: RefBook): LoopTool[] {
  const names = repositories.map((loaded) => repositoryName(loaded.repo));
  const product = names[0]!;
  // One repository: no parameter, the prompts stay as they were.
  const repositoryProperty: Record<string, unknown> =
    names.length > 1
      ? {
          repository: {
            type: "string",
            enum: names,
            description: `The repository (default ${product}, the product repository).`,
          },
        }
      : {};

  const pick = (value: string | null | undefined): LoadedRepository => {
    const wanted = (value ?? "").trim();
    if (!wanted) return repositories[0]!;
    const found = repositories.find((loaded) => sameRepository(repositoryName(loaded.repo), wanted));
    if (!found) throw new ToolInputError(`Unknown repository "${wanted}". Use one of: ${names.join(", ")}.`);
    return found;
  };
  const snapshotOf = (value: string | null | undefined): Snapshot => {
    const loaded = pick(value);
    if (loaded.snapshot) return loaded.snapshot;
    throw new ToolInputError(
      `${repositoryName(loaded.repo)} could not be read: ${loaded.error?.message ?? "unknown error"}`,
    );
  };
  /** "" for the product repository, " in owner/name" for another one. */
  const where = (repository: string) => (sameRepository(repository, product) ? "" : ` in ${repository}`);

  const listFiles: LoopTool = {
    name: "list_files",
    description: `Lists the repository's text files (build output, dependencies, lock files and binaries are left out), up to ${MAX_LISTED_FILES} paths.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        path_prefix: {
          type: "string",
          description: 'Only paths that start with this, e.g. "docs/" or "src/api".',
        },
      },
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(z.object({ path_prefix: prefixSchema, repository: repositorySchema }), input);
      const snapshot = snapshotOf(args.repository);
      const prefix = repositoryPath(args.path_prefix);
      const paths = inFolder(snapshot.paths, prefix);
      if (paths.length === 0)
        return `No text files start with "${echoed(prefix)}"${where(snapshot.repository)}.`;
      const shown = paths.slice(0, MAX_LISTED_FILES);
      const more =
        paths.length > shown.length
          ? `\n(${paths.length - shown.length} more; give a longer path_prefix to see them)`
          : "";
      return `${paths.length} files${prefix ? ` under "${echoed(prefix)}"` : ""}${where(snapshot.repository)}:\n${shown.join("\n")}${more}`;
    },
  };

  const searchCode: LoopTool = {
    name: "search_code",
    description: `Searches the text files for a literal text, ignoring case. Up to ${MAX_CODE_MATCHES} matches as "path:line: text".`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        query: { type: "string", description: "The literal text to find, e.g. a word, a name or a message." },
        path_prefix: { type: "string", description: 'Only files whose paths start with this, e.g. "src/".' },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(input) {
      const { query, path_prefix, repository } = parseInput(
        z.object({
          query: z.string().trim().min(1).max(200),
          path_prefix: prefixSchema,
          repository: repositorySchema,
        }),
        input,
      );
      const snapshot = snapshotOf(repository);
      const prefix = repositoryPath(path_prefix);
      const needle = query.toLowerCase();
      const matches: string[] = [];
      let more = false;
      for (const path of inFolder(snapshot.paths, prefix)) {
        const text = snapshot.files.get(path)!;
        if (!text.toLowerCase().includes(needle)) continue;
        const lines = linesOf(text);
        for (let index = 0; index < lines.length; index += 1) {
          if (!lines[index]!.toLowerCase().includes(needle)) continue;
          if (matches.length >= MAX_CODE_MATCHES) {
            more = true;
            break;
          }
          matches.push(`${path}:${index + 1}: ${lines[index]!.trim().slice(0, MAX_MATCH_LENGTH)}`);
        }
        if (more) break;
      }
      if (matches.length === 0)
        return `No matches for "${echoed(query)}"${prefix ? ` under "${echoed(prefix)}"` : ""}${where(snapshot.repository)}.`;
      return `${matches.join("\n")}${more ? "\n(more matches; narrow the query or the path_prefix)" : ""}`;
    },
  };

  const readFile: LoopTool = {
    name: "read_file",
    description: `Reads lines of a text file, numbered, up to ${MAX_READ_LINES} lines or ${MAX_READ_CHARS} characters. The result names its ref (e.g. F3) to cite.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        path: { type: "string", description: 'The file\'s path, e.g. "README.md".' },
        start_line: { type: "integer", minimum: 1, description: "First line (default 1)." },
        end_line: { type: "integer", minimum: 1, description: "Last line (default: as many as allowed)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(
        z.object({
          path: z.string().min(1).max(300),
          start_line: z.number().int().min(1).nullish(),
          end_line: z.number().int().min(1).nullish(),
          repository: repositorySchema,
        }),
        input,
      );
      const snapshot = snapshotOf(args.repository);
      const path = repositoryPath(args.path);
      const text = snapshot.files.get(path);
      if (text === undefined) {
        const folder = snapshot.paths.some((candidate) =>
          candidate.startsWith(`${path.replace(/\/$/, "")}/`),
        );
        throw new ToolInputError(
          folder
            ? `"${path}" is a folder. Use list_files with this path_prefix.`
            : `There is no text file "${path}"${where(snapshot.repository)}. Use list_files or search_code to find it.`,
        );
      }
      const lines = linesOf(text);
      const total = lines.length;
      const start = args.start_line ?? 1;
      if (start > total) throw new ToolInputError(`"${path}" has ${total} lines.`);
      let end = Math.min(args.end_line ?? total, start + MAX_READ_LINES - 1, total);
      if (end < start) throw new ToolInputError("end_line is before start_line.");
      const numbered: string[] = [];
      let length = 0;
      for (let line = start; line <= end; line += 1) {
        const entry = `${line}| ${lines[line - 1]}`;
        if (numbered.length > 0 && length + entry.length + 1 > MAX_READ_CHARS) {
          end = line - 1;
          break;
        }
        numbered.push(entry.slice(0, MAX_READ_CHARS));
        length += entry.length + 1;
      }
      const body = numbered.join("\n");
      const ref = refs.fileRange(snapshot, path, start, end, total, body);
      const rest =
        end < total ? `\n(lines ${end + 1}–${total} follow; read on with start_line ${end + 1})` : "";
      return `ref ${ref}: ${path}${where(snapshot.repository)}, lines ${start}–${end} of ${total}\n${body}${rest}`;
    },
  };

  const searchIssues: LoopTool = {
    name: "search_issues",
    description: `Searches the repository's GitHub issues (title, body and comments), not its pull requests. Up to ${MAX_ISSUES} issues; each names its ref (e.g. I12 for #12) to cite.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        query: { type: "string", description: "Words to search for." },
        state: { type: "string", enum: ["open", "closed", "all"], description: "Default: all." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(
        z.object({
          query: z.string().trim().min(1).max(200),
          state: z.enum(["open", "closed", "all"]).nullish(),
          repository: repositorySchema,
        }),
        input,
      );
      const { repo } = pick(args.repository);
      // Only this repository: qualifiers that name another one are dropped.
      const words = searchWords(args.query);
      const state = args.state && args.state !== "all" ? ` is:${args.state}` : "";
      const own = repositoryName(repo);
      const q = `repo:${own} is:issue${state} ${words}`;
      const data = await readApi<{
        items: {
          number: number;
          title: string;
          state: string;
          html_url?: string;
          repository_url?: string;
          labels?: ({ name?: string } | string)[];
          body?: string | null;
        }[];
      }>(
        repo,
        { issues: "read" },
        `/search/issues?per_page=${MAX_ISSUES}&q=${encodeURIComponent(q)}`,
        "The issue search failed",
      );
      const items = data.items
        .filter((item) => inRepositoryApi(item.repository_url, own))
        .slice(0, MAX_ISSUES);
      if (items.length === 0) return `No issues match "${echoed(words)}"${where(own)}.`;
      return items
        .map((item) => {
          const labels = labelNames(item.labels);
          const url = githubUrl(item.html_url);
          const body = (item.body ?? "").trim().slice(0, MAX_ISSUE_BODY);
          const text = [
            `${sameRepository(own, product) ? "" : own}#${item.number} [${item.state}] ${item.title}${labels.length ? ` (labels: ${labels.join(", ")})` : ""}`,
            url,
            body
              ? `${body}${(item.body ?? "").trim().length > MAX_ISSUE_BODY ? "…" : ""}`
              : "(no description)",
          ]
            .filter(Boolean)
            .join("\n");
          const ref = refs.issue(item.number, item.title, url, text, own);
          return `ref ${ref}: ${text}`;
        })
        .join("\n\n");
    },
  };

  const listPullRequests: LoopTool = {
    name: "list_pull_requests",
    description: `Lists the repository's pull requests, the most recently updated first, up to ${MAX_PULL_REQUESTS}: number, state with its time (merged, closed or opened), title, author, labels and the start of the description. Each names its ref (e.g. P34 for #34) to cite. Use it for what changed recently or what is in review.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        state: {
          type: "string",
          enum: ["open", "merged", "closed", "all"],
          description: 'Default: all. "closed" means closed without merging.',
        },
        since: {
          type: "string",
          description:
            "Only pull requests merged (state merged), closed (state closed) or updated (open or all) at or after this UTC date or time, e.g. 2026-12-08 or 2026-12-08T09:30:00Z.",
        },
        query: { type: "string", description: "Only pull requests with these words (GitHub's search)." },
      },
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(
        z.object({
          state: z.enum(["open", "merged", "closed", "all"]).nullish(),
          since: sinceSchema,
          query: z.string().trim().max(200).nullish(),
          repository: repositorySchema,
        }),
        input,
      );
      const { repo } = pick(args.repository);
      const own = repositoryName(repo);
      const state = args.state ?? "all";
      const since = sinceOf(args.since);
      const words = args.query ? searchWords(args.query) : "";
      type Pull = {
        number: number;
        title: string;
        state: string;
        draft?: boolean;
        html_url?: string;
        repository_url?: string;
        user?: { login?: string } | null;
        labels?: ({ name?: string } | string)[];
        body?: string | null;
        created_at?: string;
        updated_at?: string;
        closed_at?: string | null;
        merged_at?: string | null;
        pull_request?: { merged_at?: string | null };
        base?: { ref?: string };
      };
      let pulls: Pull[];
      let full: boolean;
      // Merged and closed ones through the search, which filters by state and
      // time: a list sorted by update can bury them under other updates.
      if (words || state === "merged" || state === "closed") {
        const qualifiers = { open: "is:open", merged: "is:merged", closed: "is:closed is:unmerged", all: "" }[
          state
        ];
        const dated = since
          ? ` ${state === "merged" ? "merged" : state === "closed" ? "closed" : "updated"}:>=${since.toISOString().slice(0, 19)}Z`
          : "";
        const q = `repo:${own} is:pr ${qualifiers}${dated} ${words}`.replace(/\s+/g, " ");
        const data = await readApi<{ total_count?: number; items: Pull[] }>(
          repo,
          { pull_requests: "read" },
          `/search/issues?per_page=${MAX_PULL_REQUESTS}&sort=updated&order=desc&q=${encodeURIComponent(q.trim())}`,
          "Could not search the pull requests",
        );
        pulls = data.items.filter((item) => inRepositoryApi(item.repository_url, own));
        full = (data.total_count ?? 0) > data.items.length;
      } else {
        const listed = state === "open" ? "open" : state === "all" ? "all" : "closed";
        const page = await readApi<Pull[]>(
          repo,
          { pull_requests: "read" },
          `/repos/${own}/pulls?state=${listed}&sort=updated&direction=desc&per_page=50`,
          "Could not list the pull requests",
        );
        pulls = page;
        full = page.length === 50;
      }
      const mergedAt = (pull: Pull) => pull.merged_at ?? pull.pull_request?.merged_at ?? null;
      const matching = pulls.filter((pull) => {
        const merged = mergedAt(pull);
        if (state === "merged" && !merged) return false;
        if (state === "closed" && (pull.state !== "closed" || merged)) return false;
        const time = state === "merged" ? merged : state === "closed" ? pull.closed_at : pull.updated_at;
        return after(time, since);
      });
      const shown = matching.slice(0, MAX_PULL_REQUESTS);
      const scope = `${state === "all" ? "" : `${state} `}pull requests${since ? ` since ${shownTime(since.toISOString())}` : ""}${words ? ` matching "${echoed(words)}"` : ""}${where(own)}`;
      if (shown.length === 0) return `No ${scope}.`;
      const entries = shown.map((pull) => {
        const merged = mergedAt(pull);
        const status = merged
          ? `merged ${shownTime(merged)}`
          : pull.state === "closed"
            ? `closed ${shownTime(pull.closed_at)}`
            : `${pull.draft ? "draft" : "open"}, opened ${shownTime(pull.created_at)}, updated ${shownTime(pull.updated_at)}`;
        const labels = labelNames(pull.labels);
        const details = [
          pull.user?.login ? `by ${pull.user.login}` : null,
          pull.base?.ref ? `into ${pull.base.ref}` : null,
          labels.length ? `labels: ${labels.join(", ")}` : null,
        ].filter(Boolean);
        const url = githubUrl(pull.html_url);
        const body = excerpt(pull.body, MAX_PULL_BODY);
        const text = [
          `${sameRepository(own, product) ? "" : own}#${pull.number} [${status}] ${pull.title}`,
          details.length ? details.join(" · ") : null,
          url,
          body || null,
        ]
          .filter(Boolean)
          .join("\n");
        return `ref ${refs.numbered("P", own, pull.number, pull.title, url, text)}: ${text}`;
      });
      // A full page that matched entirely may go on beyond it.
      const more =
        matching.length > shown.length || (full && matching.length === pulls.length)
          ? "\n(more exist; narrow with since, state or query)"
          : "";
      return `${shown.length} ${scope}:\n\n${entries.join("\n\n")}${more}`;
    },
  };

  const listReleases: LoopTool = {
    name: "list_releases",
    description: `Lists the repository's published releases, the newest first, up to ${MAX_RELEASES}: tag, name, time and the start of the release notes. Each names its ref (e.g. R1) to cite.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        since: {
          type: "string",
          description: "Only releases published at or after this UTC date or time, e.g. 2026-12-08.",
        },
      },
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(z.object({ since: sinceSchema, repository: repositorySchema }), input);
      const { repo } = pick(args.repository);
      const own = repositoryName(repo);
      const since = sinceOf(args.since);
      const releases = await readApi<
        {
          tag_name: string;
          name?: string | null;
          draft?: boolean;
          prerelease?: boolean;
          published_at?: string | null;
          html_url?: string;
          body?: string | null;
        }[]
      >(
        repo,
        { contents: "read" },
        `/repos/${own}/releases?per_page=${MAX_RELEASES}`,
        "Could not list the releases",
      );
      const shown = releases.filter((release) => !release.draft && after(release.published_at, since));
      const scope = `releases${since ? ` since ${shownTime(since.toISOString())}` : ""}${where(own)}`;
      if (shown.length === 0) return `No ${scope}.`;
      return `${shown.length} ${scope}:\n\n${shown
        .map((release) => {
          const name =
            release.name?.trim() && release.name.trim() !== release.tag_name
              ? ` "${release.name.trim()}"`
              : "";
          const url = githubUrl(release.html_url);
          const notes = excerpt(release.body, MAX_RELEASE_NOTES);
          const text = [
            `${release.tag_name}${name} [published ${shownTime(release.published_at)}${release.prerelease ? ", pre-release" : ""}]${where(own)}`,
            url,
            notes || null,
          ]
            .filter(Boolean)
            .join("\n");
          const title = `${sameRepository(own, product) ? "" : `${own} `}${release.tag_name}`;
          return `ref ${refs.release(own, release.tag_name, title, url, text)}: ${text}`;
        })
        .join("\n\n")}`;
    },
  };

  const listWorkflowRuns: LoopTool = {
    name: "list_workflow_runs",
    description: `Lists the repository's GitHub Actions workflow runs (builds, checks, deploys), the newest first, up to ${MAX_RUNS}: workflow, result, trigger, branch, commit and time. Each names its ref (e.g. W1) to cite. A run's result is the workflow's, even when it skipped its jobs; for what was deployed where, list_deployments is exact when the repository uses GitHub deployments.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        workflow: {
          type: "string",
          description: 'Only runs of this workflow: its name or file, e.g. "Deploy" or "deploy.yml".',
        },
        since: {
          type: "string",
          description: "Only runs started at or after this UTC date or time, e.g. 2026-12-08T09:30:00Z.",
        },
      },
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(
        z.object({
          workflow: z.string().trim().max(200).nullish(),
          since: sinceSchema,
          repository: repositorySchema,
        }),
        input,
      );
      const { repo } = pick(args.repository);
      const own = repositoryName(repo);
      const since = sinceOf(args.since);
      const created = since ? `&created=${encodeURIComponent(`>=${since.toISOString().slice(0, 19)}Z`)}` : "";
      let path = `/repos/${own}/actions/runs?per_page=${MAX_RUNS}${created}`;
      let workflowName: string | null = null;
      if (args.workflow) {
        const wanted = args.workflow.toLowerCase();
        const { workflows } = await readApi<{ workflows: { id: number; name: string; path: string }[] }>(
          repo,
          { actions: "read" },
          `/repos/${own}/actions/workflows?per_page=100`,
          "Could not list the workflows",
        );
        const file = (item: { path: string }) => item.path.split("/").at(-1)!.toLowerCase();
        const found =
          workflows.find((item) => item.name.toLowerCase() === wanted || file(item) === wanted) ??
          workflows.find((item) => item.name.toLowerCase().includes(wanted) || file(item).includes(wanted));
        if (!found) {
          const known = workflows.map((item) => `${item.name} (${item.path.split("/").at(-1)})`).join(", ");
          return `No workflow matches "${echoed(args.workflow)}"${where(own)}. ${known ? `Workflows: ${known}.` : "The repository has no workflows."}`;
        }
        workflowName = found.name;
        path = `/repos/${own}/actions/workflows/${found.id}/runs?per_page=${MAX_RUNS}${created}`;
      }
      const data = await readApi<{
        total_count: number;
        workflow_runs: {
          id: number;
          name?: string | null;
          display_title?: string;
          run_number?: number;
          event?: string;
          status?: string | null;
          conclusion?: string | null;
          head_branch?: string | null;
          head_sha?: string;
          created_at?: string;
          run_started_at?: string;
          updated_at?: string;
          html_url?: string;
        }[];
      }>(repo, { actions: "read" }, path, "Could not list the workflow runs");
      const runs = data.workflow_runs.slice(0, MAX_RUNS);
      const scope = `workflow runs${workflowName ? ` of "${workflowName}"` : ""}${since ? ` since ${shownTime(since.toISOString())}` : ""}${where(own)}`;
      if (runs.length === 0) return `No ${scope}.`;
      const entries = runs.map((run) => {
        const result =
          run.status === "completed" ? (run.conclusion ?? "completed") : (run.status ?? "unknown");
        const started = run.run_started_at ?? run.created_at;
        const minutes =
          run.status === "completed" && started && run.updated_at
            ? Math.max(0, Math.round((Date.parse(run.updated_at) - Date.parse(started)) / 60_000))
            : null;
        const url = githubUrl(run.html_url);
        const text = [
          `${run.name ?? "workflow"} #${run.run_number ?? run.id} [${result}] ${run.display_title ?? ""}`.trim(),
          [
            run.event ? `trigger ${run.event}` : null,
            run.head_branch ? `branch ${run.head_branch}` : null,
            run.head_sha ? `commit ${run.head_sha.slice(0, 7)}` : null,
            `started ${shownTime(started)}`,
            minutes !== null && !Number.isNaN(minutes) ? `took ${minutes} min` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          url,
        ]
          .filter(Boolean)
          .join("\n");
        const title = `${sameRepository(own, product) ? "" : `${own} `}${run.name ?? "workflow"} #${run.run_number ?? run.id}`;
        return `ref ${refs.run(own, run.id, title, url, text)}: ${text}`;
      });
      const more =
        data.total_count > runs.length
          ? `\n(${data.total_count} runs in all; narrow with workflow or since)`
          : "";
      return `${runs.length} ${scope}:\n\n${entries.join("\n\n")}${more}`;
    },
  };

  const listDeployments: LoopTool = {
    name: "list_deployments",
    description: `Lists the repository's GitHub deployments, the newest first, up to ${MAX_DEPLOYMENTS}: environment (e.g. staging, production), the deployed tag or branch and commit, time and state (success, failure, in_progress; inactive: replaced by a newer deployment). Each names its ref (e.g. D1) to cite. Repositories that deploy without GitHub deployments have none: use list_workflow_runs there.`,
    inputSchema: {
      type: "object",
      properties: {
        ...repositoryProperty,
        environment: { type: "string", description: 'Only this environment, e.g. "production".' },
        since: {
          type: "string",
          description: "Only deployments created at or after this UTC date or time, e.g. 2026-12-08.",
        },
      },
      additionalProperties: false,
    },
    async run(input) {
      const args = parseInput(
        z.object({
          environment: z.string().trim().max(200).nullish(),
          since: sinceSchema,
          repository: repositorySchema,
        }),
        input,
      );
      const { repo } = pick(args.repository);
      const own = repositoryName(repo);
      const since = sinceOf(args.since);
      const environment = args.environment ? `&environment=${encodeURIComponent(args.environment)}` : "";
      type Deployment = {
        id: number;
        environment?: string;
        ref?: string;
        sha?: string;
        created_at?: string;
        description?: string | null;
      };
      const deployments = await readApi<Deployment[]>(
        repo,
        { deployments: "read" },
        `/repos/${own}/deployments?per_page=${MAX_DEPLOYMENTS}${environment}`,
        "Could not list the deployments",
      );
      const shown = deployments.filter((deployment) => after(deployment.created_at, since));
      const scope = `deployments${args.environment ? ` to ${echoed(args.environment)}` : ""}${since ? ` since ${shownTime(since.toISOString())}` : ""}${where(own)}`;
      if (shown.length === 0) {
        return `No ${scope}.${deployments.length === 0 && !args.environment ? " The repository may deploy without GitHub deployments: see list_workflow_runs." : ""}`;
      }
      type Status = { state?: string; log_url?: string | null; environment_url?: string | null };
      const statuses = await Promise.all(
        shown.slice(0, MAX_DEPLOYMENT_STATUSES).map((deployment) =>
          readApi<Status[]>(
            repo,
            { deployments: "read" },
            `/repos/${own}/deployments/${deployment.id}/statuses?per_page=1`,
            "Could not read a deployment's state",
          ).then(
            (list) => list[0] ?? null,
            () => null,
          ),
        ),
      );
      const entries = shown.map((deployment, index) => {
        const status = index < statuses.length ? statuses[index] : undefined;
        const state = status === undefined ? "state not looked up" : (status?.state ?? "unknown");
        const url = githubUrl(status?.log_url);
        const target = deployment.environment ?? "unknown environment";
        const text = [
          `${target} ← ${deployment.ref ?? "?"}${deployment.sha ? ` (commit ${deployment.sha.slice(0, 7)})` : ""} [${state}] ${shownTime(deployment.created_at)}`,
          deployment.description?.trim() ? excerpt(deployment.description, 200) : null,
          status?.environment_url ? `environment: ${status.environment_url}` : null,
          url,
        ]
          .filter(Boolean)
          .join("\n");
        const title = `${sameRepository(own, product) ? "" : `${own} `}${target} ← ${deployment.ref ?? "?"}`;
        return `ref ${refs.deployment(own, deployment.id, title, url, text)}: ${text}`;
      });
      // A full page whose oldest is still in time may go on beyond it.
      const more =
        deployments.length === MAX_DEPLOYMENTS && after(deployments.at(-1)?.created_at, since)
          ? "\n(more exist; narrow with since or environment)"
          : "";
      return `${shown.length} ${scope}:\n\n${entries.join("\n\n")}${more}`;
    },
  };

  return [
    listFiles,
    searchCode,
    readFile,
    searchIssues,
    listPullRequests,
    listReleases,
    listWorkflowRuns,
    listDeployments,
  ];
}

/** The words of a search, without qualifiers that would name another repository or kind. */
function searchWords(query: string): string {
  const words = query
    .replace(/\b(?:repo|org|user|owner|in|is|type)\s*:\s*\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!words) throw new ToolInputError("Give words to search for.");
  return words;
}

/** Whether a search result's `repository_url` is `own`'s (results without one are kept). */
function inRepositoryApi(url: string | undefined, own: string): boolean {
  return url?.toLowerCase().endsWith(`/repos/${own.toLowerCase()}`) ?? true;
}

/** A tool call in a few words, for the test console and the conversation log. */
export function describeCall(call: { name: string; input: unknown }): string {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : "");
  const where = input.repository ? ` in ${text(input.repository)}` : "";
  const since = input.since ? ` since ${text(input.since)}` : "";
  switch (call.name) {
    case "list_files":
      return `list_files ${text(input.path_prefix) || "/"}${where}`;
    case "search_code":
      return `search_code "${text(input.query)}"${input.path_prefix ? ` in ${text(input.path_prefix)}` : ""}${where}`;
    case "read_file": {
      const range =
        typeof input.start_line === "number" || typeof input.end_line === "number"
          ? ` ${typeof input.start_line === "number" ? input.start_line : 1}-${typeof input.end_line === "number" ? input.end_line : ""}`
          : "";
      return `read_file ${text(input.path)}${range}${where}`;
    }
    case "search_issues":
      return `search_issues "${text(input.query)}"${input.state ? ` (${text(input.state)})` : ""}${where}`;
    case "list_pull_requests":
      return `list_pull_requests${input.state ? ` ${text(input.state)}` : ""}${since}${input.query ? ` "${text(input.query)}"` : ""}${where}`;
    case "list_releases":
      return `list_releases${since}${where}`;
    case "list_workflow_runs":
      return `list_workflow_runs${input.workflow ? ` "${text(input.workflow)}"` : ""}${since}${where}`;
    case "list_deployments":
      return `list_deployments${input.environment ? ` ${text(input.environment)}` : ""}${since}${where}`;
    default:
      return call.name;
  }
}

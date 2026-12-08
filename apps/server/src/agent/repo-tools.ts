import { z } from "zod";
import type { RetrievedSource } from "@crew/shared/api/agents";
import { GithubError, githubJson } from "../github/client";
import { notFoundMessage, repositoryAccess, type GithubRepository, type Snapshot } from "../github/snapshot";
import { ToolInputError, type LoopTool } from "./tool-loop";

export const MAX_LISTED_FILES = 200;
export const MAX_CODE_MATCHES = 30;
const MAX_MATCH_LENGTH = 200;
export const MAX_READ_LINES = 400;
export const MAX_READ_CHARS = 40_000;
const MAX_ISSUES = 10;
const MAX_ISSUE_BODY = 500;
/** What a ref keeps of its text for the test console. */
const MAX_REF_TEXT = 4_000;

/**
 * The refs of what the model read: `F1`, `F2`, … for lines of a file (a
 * permalink to the commit), `I12` for issue #12. The posted links come from
 * the refs the answer cites, never from the model's text.
 */
export class RefBook {
  readonly sources: RetrievedSource[] = [];
  private readonly byKey = new Map<string, string>();
  private files = 0;

  constructor(private readonly snapshot: Pick<Snapshot, "repository" | "commit">) {}

  private add(
    key: string,
    ref: string,
    source: Omit<RetrievedSource, "ref" | "knowledgeSourceName" | "section">,
  ) {
    this.byKey.set(key, ref);
    this.sources.push({
      ref,
      knowledgeSourceName: this.snapshot.repository,
      section: null,
      ...source,
      text: source.text.length > MAX_REF_TEXT ? `${source.text.slice(0, MAX_REF_TEXT)}…` : source.text,
    });
    return ref;
  }

  /** Lines `start` to `end` of a file with `total` lines. */
  fileRange(path: string, start: number, end: number, total: number, text: string): string {
    const key = `F\n${path}\n${start}\n${end}`;
    const known = this.byKey.get(key);
    if (known) return known;
    this.files += 1;
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return this.add(key, `F${this.files}`, {
      title: start === 1 && end === total ? path : `${path} (lines ${start}–${end})`,
      url: `https://github.com/${this.snapshot.repository}/blob/${this.snapshot.commit}/${encoded}#L${start}-L${end}`,
      text,
    });
  }

  issue(number: number, title: string, url: string | null, text: string): string {
    const key = `I\n${number}`;
    return this.byKey.get(key) ?? this.add(key, `I${number}`, { title: `#${number} ${title}`, url, text });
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

/** The read-only tools over a repository's snapshot and its issues; only this repository. */
export function repositoryTools(repo: GithubRepository, snapshot: Snapshot, refs: RefBook): LoopTool[] {
  const listFiles: LoopTool = {
    name: "list_files",
    description: `Lists the repository's text files (build output, dependencies, lock files and binaries are left out), up to ${MAX_LISTED_FILES} paths.`,
    inputSchema: {
      type: "object",
      properties: {
        path_prefix: {
          type: "string",
          description: 'Only paths that start with this, e.g. "docs/" or "src/api".',
        },
      },
      additionalProperties: false,
    },
    async run(input) {
      const { path_prefix } = parseInput(z.object({ path_prefix: prefixSchema }), input);
      const prefix = repositoryPath(path_prefix);
      const paths = inFolder(snapshot.paths, prefix);
      if (paths.length === 0) return `No text files start with "${prefix}".`;
      const shown = paths.slice(0, MAX_LISTED_FILES);
      const more =
        paths.length > shown.length
          ? `\n(${paths.length - shown.length} more; give a longer path_prefix to see them)`
          : "";
      return `${paths.length} files${prefix ? ` under "${prefix}"` : ""}:\n${shown.join("\n")}${more}`;
    },
  };

  const searchCode: LoopTool = {
    name: "search_code",
    description: `Searches the text files for a literal text, ignoring case. Up to ${MAX_CODE_MATCHES} matches as "path:line: text".`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The literal text to find, e.g. a word, a name or a message." },
        path_prefix: { type: "string", description: 'Only files whose paths start with this, e.g. "src/".' },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(input) {
      const { query, path_prefix } = parseInput(
        z.object({ query: z.string().trim().min(1).max(200), path_prefix: prefixSchema }),
        input,
      );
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
      if (matches.length === 0) return `No matches for "${query}"${prefix ? ` under "${prefix}"` : ""}.`;
      return `${matches.join("\n")}${more ? "\n(more matches; narrow the query or the path_prefix)" : ""}`;
    },
  };

  const readFile: LoopTool = {
    name: "read_file",
    description: `Reads lines of a text file, numbered, up to ${MAX_READ_LINES} lines or ${MAX_READ_CHARS} characters. The result names its ref (e.g. F3) to cite.`,
    inputSchema: {
      type: "object",
      properties: {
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
        }),
        input,
      );
      const path = repositoryPath(args.path);
      const text = snapshot.files.get(path);
      if (text === undefined) {
        const folder = snapshot.paths.some((candidate) =>
          candidate.startsWith(`${path.replace(/\/$/, "")}/`),
        );
        throw new ToolInputError(
          folder
            ? `"${path}" is a folder. Use list_files with this path_prefix.`
            : `There is no text file "${path}". Use list_files or search_code to find it.`,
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
      const ref = refs.fileRange(path, start, end, total, body);
      const rest =
        end < total ? `\n(lines ${end + 1}–${total} follow; read on with start_line ${end + 1})` : "";
      return `ref ${ref}: ${path}, lines ${start}–${end} of ${total}\n${body}${rest}`;
    },
  };

  const searchIssues: LoopTool = {
    name: "search_issues",
    description: `Searches the repository's GitHub issues (title, body and comments). Up to ${MAX_ISSUES} issues; each names its ref (e.g. I12 for #12) to cite.`,
    inputSchema: {
      type: "object",
      properties: {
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
        }),
        input,
      );
      // Only this repository: qualifiers that name another one are dropped.
      const words = args.query.replace(/\b(?:repo|org|user|owner|in|is|type)\s*:\s*\S+/gi, " ").trim();
      if (!words) throw new ToolInputError("Give words to search for.");
      const state = args.state && args.state !== "all" ? ` is:${args.state}` : "";
      const own = `${repo.owner}/${repo.name}`;
      const q = `repo:${own} is:issue${state} ${words}`;
      let data: {
        total_count: number;
        items: {
          number: number;
          title: string;
          state: string;
          html_url?: string;
          repository_url?: string;
          labels?: ({ name?: string } | string)[];
          body?: string | null;
        }[];
      };
      try {
        const access = await repositoryAccess(repo, { issues: "read" });
        data = await githubJson(
          {
            path: `/search/issues?per_page=${MAX_ISSUES}&q=${encodeURIComponent(q)}`,
            authorization: access.authorization,
          },
          notFoundMessage(repo, access),
        );
      } catch (error) {
        if (error instanceof GithubError)
          throw new ToolInputError(`The issue search failed: ${error.message}`);
        throw error;
      }
      const items = data.items
        .filter((item) => item.repository_url?.toLowerCase().endsWith(`/repos/${own.toLowerCase()}`) ?? true)
        .slice(0, MAX_ISSUES);
      if (items.length === 0) return `No issues match "${words}".`;
      return items
        .map((item) => {
          const labels = (item.labels ?? [])
            .map((label) => (typeof label === "string" ? label : (label.name ?? "")))
            .filter(Boolean);
          const url = item.html_url?.startsWith("https://github.com/") ? item.html_url : null;
          const body = (item.body ?? "").trim().slice(0, MAX_ISSUE_BODY);
          const text = [
            `#${item.number} [${item.state}] ${item.title}${labels.length ? ` (labels: ${labels.join(", ")})` : ""}`,
            url,
            body
              ? `${body}${(item.body ?? "").trim().length > MAX_ISSUE_BODY ? "…" : ""}`
              : "(no description)",
          ]
            .filter(Boolean)
            .join("\n");
          const ref = refs.issue(item.number, item.title, url, text);
          return `ref ${ref}: ${text}`;
        })
        .join("\n\n");
    },
  };

  return [listFiles, searchCode, readFile, searchIssues];
}

/** A tool call in a few words, for the test console and the conversation log. */
export function describeCall(call: { name: string; input: unknown }): string {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : "");
  switch (call.name) {
    case "list_files":
      return `list_files ${text(input.path_prefix) || "/"}`;
    case "search_code":
      return `search_code "${text(input.query)}"${input.path_prefix ? ` in ${text(input.path_prefix)}` : ""}`;
    case "read_file": {
      const range =
        typeof input.start_line === "number" || typeof input.end_line === "number"
          ? ` ${typeof input.start_line === "number" ? input.start_line : 1}-${typeof input.end_line === "number" ? input.end_line : ""}`
          : "";
      return `read_file ${text(input.path)}${range}`;
    }
    case "search_issues":
      return `search_issues "${text(input.query)}"${input.state ? ` (${text(input.state)})` : ""}`;
    default:
      return call.name;
  }
}

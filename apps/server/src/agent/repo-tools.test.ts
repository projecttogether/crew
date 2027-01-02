import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearInstallationTokensForTests } from "../github/app-auth";
import { GithubError } from "../github/client";
import type { Snapshot } from "../github/snapshot";
import { testAppKey } from "../test/github";
import { RefBook, repositoryTools, describeCall, MAX_READ_CHARS, sinceOf } from "./repo-tools";
import type { LoadedRepository } from "./repositories";
import { ToolInputError } from "./tool-loop";

const COMMIT = "abcdef0123456789abcdef0123456789abcdef01";

function snapshot(files: Record<string, string>, repository = "example-org/app"): Snapshot {
  return {
    repository,
    commit: COMMIT,
    branch: "main",
    fetchedAt: new Date(),
    files: new Map(Object.entries(files)),
    paths: Object.keys(files).sort(),
    truncated: false,
    access: "anonymous",
  };
}

function loaded(
  repository: string,
  files: Record<string, string> | null,
  credentials: { appId: string; privateKey: string } | null = null,
): LoadedRepository {
  const [owner, name] = repository.split("/") as [string, string];
  return {
    repo: { owner, name, credentials, contextFiles: [] },
    snapshot: files ? snapshot(files, repository) : null,
    error: files ? null : new GithubError("not_found", `${repository} was not found`),
  };
}

function toolsWith(repositories: LoadedRepository[]) {
  const refs = new RefBook("example-org/app");
  const tools = repositoryTools(repositories, refs);
  const run = (name: string, input: unknown) => tools.find((tool) => tool.name === name)!.run(input);
  return { refs, run, tools };
}

function toolsFor(files: Record<string, string>) {
  return toolsWith([loaded("example-org/app", files)]);
}

/** Answers GitHub requests by "METHOD url" (the query string included); unknown ones get a 404. */
function github(routes: Record<string, () => Response>) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    const route = routes[`${init?.method ?? "GET"} ${url}`];
    return route ? route() : new Response("{}", { status: 404 });
  });
  return urls;
}

const API = "https://api.github.com";

beforeEach(() => clearInstallationTokensForTests());
afterEach(() => vi.unstubAllGlobals());

describe("paths", () => {
  it.each(["/etc/passwd", "../other/README.md", "docs/../../x", "docs\\x"])("rejects %s", async (path) => {
    const { run } = toolsFor({ "README.md": "x" });
    await expect(run("read_file", { path })).rejects.toBeInstanceOf(ToolInputError);
    await expect(run("list_files", { path_prefix: path })).rejects.toBeInstanceOf(ToolInputError);
  });

  it("knows only the snapshot's files", async () => {
    const { run } = toolsFor({ "docs/VISION.md": "x" });
    await expect(run("read_file", { path: "secrets.env" })).rejects.toThrow(/no text file "secrets.env"/);
    await expect(run("read_file", { path: "docs" })).rejects.toThrow(/is a folder/);
    await expect(run("read_file", {})).rejects.toThrow(/Invalid input/);
  });
});

describe("list_files", () => {
  it("lists up to 200 paths under a prefix", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 250 }, (_, index) => [`src/f${String(index).padStart(3, "0")}.ts`, ""]),
    );
    const { run } = toolsFor({ ...files, "README.md": "" });
    const listed = await run("list_files", { path_prefix: "src/" });
    expect(listed.split("\n")).toHaveLength(202);
    expect(listed).toMatch(/^250 files under "src\/":\nsrc\/f000.ts/);
    expect(listed).toContain("(50 more; give a longer path_prefix to see them)");
    expect(await run("list_files", { path_prefix: "./README" })).toBe('1 files under "README":\nREADME.md');
    expect(await run("list_files", { path_prefix: "nothing/" })).toBe('No text files start with "nothing/".');
  });
});

describe("search_code", () => {
  it("finds literal text in any case, up to 30 matches, lines cut to 200 characters", async () => {
    const long = `const planetary = "${"x".repeat(300)}";`;
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index} PLANETARY`).join("\n");
    const { run } = toolsFor({ "a.ts": `first\n${long}\n`, "b.md": lines, "c.ts": "(regex.*) Planetary" });
    const found = await run("search_code", { query: "planetary" });
    const rows = found.split("\n");
    expect(rows[0]).toBe(`a.ts:2: ${long.slice(0, 200)}`);
    expect(rows[1]).toBe("b.md:1: line 0 PLANETARY");
    expect(rows).toHaveLength(31);
    expect(rows.at(-1)).toBe("(more matches; narrow the query or the path_prefix)");
    expect(await run("search_code", { query: "(regex.*)", path_prefix: "c" })).toBe(
      "c.ts:1: (regex.*) Planetary",
    );
    expect(await run("search_code", { query: "missing" })).toBe('No matches for "missing".');
  });
});

describe("read_file", () => {
  it("reads numbered lines with a ref and a permalink to the commit", async () => {
    const text = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
    const { run, refs } = toolsFor({ "docs/My File.md": text });
    const read = await run("read_file", { path: "docs/My File.md", start_line: 10, end_line: 12 });
    expect(read).toBe(
      "ref F1: docs/My File.md, lines 10–12 of 500\n10| line 10\n11| line 11\n12| line 12\n(lines 13–500 follow; read on with start_line 13)",
    );
    expect(refs.sources[0]).toMatchObject({
      ref: "F1",
      knowledgeSourceName: "example-org/app",
      title: "docs/My File.md (lines 10–12)",
      url: `https://github.com/example-org/app/blob/${COMMIT}/docs/My%20File.md#L10-L12`,
    });
    // The same range keeps its ref.
    expect(await run("read_file", { path: "docs/My File.md", start_line: 10, end_line: 12 })).toContain(
      "ref F1:",
    );
    const whole = await run("read_file", { path: "docs/My File.md" });
    expect(whole).toMatch(/^ref F2: docs\/My File.md, lines 1–400 of 500\n/);
    await expect(run("read_file", { path: "docs/My File.md", start_line: 501 })).rejects.toThrow(
      "has 500 lines",
    );
  });

  it("stops at 40,000 characters", async () => {
    const text = Array.from({ length: 300 }, () => "y".repeat(199)).join("\n");
    const { run } = toolsFor({ "big.txt": text });
    const read = await run("read_file", { path: "big.txt" });
    expect(read.length).toBeLessThan(MAX_READ_CHARS + 200);
    expect(read).toMatch(/^ref F1: big.txt, lines 1–\d+ of 300/);
    expect(read).toContain("follow; read on with start_line");
  });
});

describe("search_issues", () => {
  it("searches only the agent's repository and gives each issue a ref", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      urls.push(String(input));
      return Response.json({
        total_count: 2,
        items: [
          {
            number: 12,
            title: "Planetary chart is slow",
            state: "open",
            html_url: "https://github.com/example-org/app/issues/12",
            repository_url: "https://api.github.com/repos/example-org/app",
            labels: [{ name: "bug" }],
            body: "b".repeat(600),
          },
          {
            number: 99,
            title: "Elsewhere",
            state: "open",
            html_url: "https://github.com/other/repo/issues/99",
            repository_url: "https://api.github.com/repos/other/repo",
            body: null,
          },
        ],
      });
    });
    const { run, refs } = toolsFor({});
    const found = await run("search_issues", { query: "chart repo:other/repo", state: "open" });
    expect(new URL(urls[0]!).searchParams.get("q")).toBe("repo:example-org/app is:issue is:open chart");
    expect(found).toBe(
      `ref I12: #12 [open] Planetary chart is slow (labels: bug)\nhttps://github.com/example-org/app/issues/12\n${"b".repeat(500)}…`,
    );
    expect(refs.sources).toMatchObject([
      {
        ref: "I12",
        title: "#12 Planetary chart is slow",
        url: "https://github.com/example-org/app/issues/12",
      },
    ]);
  });

  it("reports a failed search to the model", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    );
    const { run } = toolsFor({});
    await expect(run("search_issues", { query: "x" })).rejects.toThrow(
      /The issue search failed: GitHub's rate limit/,
    );
  });
});

describe("several repositories", () => {
  const two = () =>
    toolsWith([
      loaded("example-org/app", { "README.md": "app" }),
      loaded("example-org/content", { "docs/deploy.md": "one\ntwo\n" }),
    ]);

  it("offers a repository parameter only when there is more than one", () => {
    const one = toolsFor({}).tools.find((tool) => tool.name === "read_file")!;
    expect(one.inputSchema).not.toHaveProperty("properties.repository");
    const read = two().tools.find((tool) => tool.name === "read_file")!;
    expect(read.inputSchema).toMatchObject({
      properties: { repository: { enum: ["example-org/app", "example-org/content"] } },
    });
  });

  it("reads another repository's files, with its own permalinks, and the product repository by default", async () => {
    const { run, refs } = two();
    expect(await run("read_file", { path: "README.md" })).toBe("ref F1: README.md, lines 1–1 of 1\n1| app");
    expect(await run("read_file", { path: "docs/deploy.md", repository: "Example-Org/Content" })).toBe(
      "ref F2: docs/deploy.md in example-org/content, lines 1–2 of 2\n1| one\n2| two",
    );
    expect(refs.sources[1]).toMatchObject({
      ref: "F2",
      knowledgeSourceName: "example-org/content",
      title: "example-org/content: docs/deploy.md",
      url: `https://github.com/example-org/content/blob/${COMMIT}/docs/deploy.md#L1-L2`,
    });
    await expect(run("read_file", { path: "docs/deploy.md" })).rejects.toThrow(/no text file/);
    expect(await run("list_files", { repository: "example-org/content" })).toBe(
      "1 files in example-org/content:\ndocs/deploy.md",
    );
  });

  it("refuses repositories that are not the agent's, and names one it could not read", async () => {
    const { run } = toolsWith([loaded("example-org/app", {}), loaded("example-org/private", null)]);
    await expect(run("list_files", { repository: "other/repo" })).rejects.toThrow(
      'Unknown repository "other/repo". Use one of: example-org/app, example-org/private.',
    );
    await expect(run("search_code", { query: "x", repository: "example-org/private" })).rejects.toThrow(
      "example-org/private could not be read: example-org/private was not found",
    );
  });

  it("gives another repository's issues refs with its name", async () => {
    const urls = github({
      [`GET ${API}/search/issues?per_page=10&q=${encodeURIComponent("repo:example-org/content is:issue deploy")}`]:
        () =>
          Response.json({
            total_count: 1,
            items: [
              {
                number: 7,
                title: "Deploy fails",
                state: "closed",
                html_url: "https://github.com/example-org/content/issues/7",
                repository_url: "https://api.github.com/repos/example-org/content",
                body: "",
              },
            ],
          }),
    });
    const { run, refs } = two();
    expect(await run("search_issues", { query: "deploy", repository: "example-org/content" })).toBe(
      "ref example-org/content#7: example-org/content#7 [closed] Deploy fails\nhttps://github.com/example-org/content/issues/7\n(no description)",
    );
    expect(urls).toHaveLength(1);
    expect(refs.sources[0]).toMatchObject({
      ref: "example-org/content#7",
      title: "example-org/content#7 Deploy fails",
    });
  });
});

describe("list_pull_requests", () => {
  const pull = (number: number, fields: Record<string, unknown>) => ({
    number,
    title: `Change ${number}`,
    state: "closed",
    html_url: `https://github.com/example-org/app/pull/${number}`,
    user: { login: "dev-one" },
    labels: [{ name: "enhancement" }],
    body: "Adds <!-- template --> the   thing.",
    created_at: "2026-12-01T08:00:00Z",
    updated_at: "2026-12-09T10:00:00Z",
    closed_at: null,
    merged_at: null,
    base: { ref: "main" },
    ...fields,
  });

  const search = (q: string) =>
    `GET ${API}/search/issues?per_page=30&sort=updated&order=desc&q=${encodeURIComponent(q)}`;
  const found = (item: Record<string, unknown>, merged: string | null = null) => ({
    ...item,
    repository_url: "https://api.github.com/repos/example-org/app",
    pull_request: { merged_at: merged },
  });

  it("finds merged pull requests since a time with GitHub's search", async () => {
    const urls = github({
      [search("repo:example-org/app is:pr is:merged merged:>=2026-12-08T08:00:00Z")]: () =>
        Response.json({
          total_count: 31,
          items: [
            found(
              pull(56, { merged_at: undefined, closed_at: "2026-12-10T06:53:59Z", base: undefined }),
              "2026-12-10T06:53:59Z",
            ),
          ],
        }),
      [search("repo:example-org/app is:pr is:closed is:unmerged")]: () =>
        Response.json({ total_count: 1, items: [found(pull(55, { closed_at: "2026-12-09T12:00:00Z" }))] }),
    });
    const { run, refs } = toolsFor({});
    const listed = await run("list_pull_requests", { state: "merged", since: "2026-12-08T08:00:00Z" });
    expect(urls).toHaveLength(1);
    expect(listed).toBe(
      "1 merged pull requests since 2026-12-08 08:00 UTC:\n\nref P56: #56 [merged 2026-12-10 06:53 UTC] Change 56\nby dev-one · labels: enhancement\nhttps://github.com/example-org/app/pull/56\nAdds the thing.\n(more exist; narrow with since, state or query)",
    );
    expect(refs.sources).toMatchObject([
      { ref: "P56", title: "#56 Change 56", url: "https://github.com/example-org/app/pull/56" },
    ]);
    const closed = await run("list_pull_requests", { state: "closed" });
    expect(closed).toContain("ref P55: #55 [closed 2026-12-09 12:00 UTC]");
    expect(closed).not.toContain("more exist");
  });

  it("lists open pull requests, newest updates first", async () => {
    github({
      [`GET ${API}/repos/example-org/app/pulls?state=open&sort=updated&direction=desc&per_page=50`]: () =>
        Response.json([
          pull(57, { state: "open" }),
          pull(30, { state: "open", updated_at: "2026-11-01T00:00:00Z" }),
        ]),
    });
    const { run } = toolsFor({});
    const listed = await run("list_pull_requests", { state: "open", since: "2026-12-08" });
    expect(listed).toContain("1 open pull requests since 2026-12-08 00:00 UTC");
    expect(listed).toContain(
      "ref P57: #57 [open, opened 2026-12-01 08:00 UTC, updated 2026-12-09 10:00 UTC]",
    );
  });

  it("searches pull requests by words with GitHub's search", async () => {
    const q = "repo:example-org/app is:pr is:open sentry";
    const urls = github({
      [`GET ${API}/search/issues?per_page=30&sort=updated&order=desc&q=${encodeURIComponent(q)}`]: () =>
        Response.json({
          items: [
            {
              ...pull(60, { state: "open", draft: true }),
              repository_url: "https://api.github.com/repos/example-org/app",
              pull_request: { merged_at: null },
            },
          ],
        }),
    });
    const { run } = toolsFor({});
    expect(await run("list_pull_requests", { state: "open", query: "sentry repo:other/x" })).toContain(
      "ref P60: #60 [draft, opened 2026-12-01 08:00 UTC, updated 2026-12-09 10:00 UTC] Change 60",
    );
    expect(urls).toHaveLength(1);
  });

  it("rejects a since it cannot read", async () => {
    const { run } = toolsFor({});
    await expect(run("list_pull_requests", { since: "last week" })).rejects.toThrow(/since: use a date/);
    expect(sinceOf("2026-12-08")?.toISOString()).toBe("2026-12-08T00:00:00.000Z");
    expect(sinceOf(" ")).toBeNull();
  });
});

describe("list_releases", () => {
  it("lists published releases with their notes, without drafts", async () => {
    github({
      [`GET ${API}/repos/example-org/app/releases?per_page=15`]: () =>
        Response.json([
          { tag_name: "v1.1.0", name: "v1.1.0", draft: true, published_at: null },
          {
            tag_name: "v1.0.0",
            name: "First release",
            prerelease: false,
            published_at: "2026-12-10T03:27:00Z",
            html_url: "https://github.com/example-org/app/releases/tag/v1.0.0",
            body: "## Changes\n- One",
          },
          { tag_name: "v0.9.0", published_at: "2026-11-01T00:00:00Z" },
        ]),
    });
    const { run, refs } = toolsFor({});
    expect(await run("list_releases", { since: "2026-12-01" })).toBe(
      '1 releases since 2026-12-01 00:00 UTC:\n\nref R1: v1.0.0 "First release" [published 2026-12-10 03:27 UTC]\nhttps://github.com/example-org/app/releases/tag/v1.0.0\n## Changes - One',
    );
    expect(refs.sources).toMatchObject([{ ref: "R1", title: "v1.0.0" }]);
  });
});

describe("list_workflow_runs", () => {
  it("finds a workflow by name and lists its runs since a time", async () => {
    const created = encodeURIComponent(">=2026-12-08T08:00:00Z");
    const urls = github({
      [`GET ${API}/repos/example-org/app/actions/workflows?per_page=100`]: () =>
        Response.json({
          workflows: [
            { id: 1, name: "Checks", path: ".github/workflows/checks.yml" },
            { id: 2, name: "Deploy", path: ".github/workflows/deploy.yml" },
          ],
        }),
      [`GET ${API}/repos/example-org/app/actions/workflows/2/runs?per_page=30&created=${created}`]: () =>
        Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 900,
              name: "Deploy",
              display_title: "docs: Update",
              run_number: 57,
              event: "workflow_run",
              status: "completed",
              conclusion: "success",
              head_branch: "main",
              head_sha: "1234567890abcdef",
              run_started_at: "2026-12-10T07:52:26Z",
              updated_at: "2026-12-10T07:55:30Z",
              html_url: "https://github.com/example-org/app/actions/runs/900",
            },
          ],
        }),
    });
    const { run, refs } = toolsFor({});
    expect(await run("list_workflow_runs", { workflow: "deploy.yml", since: "2026-12-08T08:00:00Z" })).toBe(
      '1 workflow runs of "Deploy" since 2026-12-08 08:00 UTC:\n\nref W1: Deploy #57 [success] docs: Update\ntrigger workflow_run · branch main · commit 1234567 · started 2026-12-10 07:52 UTC · took 3 min\nhttps://github.com/example-org/app/actions/runs/900',
    );
    expect(urls).toHaveLength(2);
    expect(refs.sources).toMatchObject([{ ref: "W1", title: "Deploy #57" }]);
    expect(await run("list_workflow_runs", { workflow: "release" })).toBe(
      'No workflow matches "release". Workflows: Checks (checks.yml), Deploy (deploy.yml).',
    );
  });
});

describe("list_deployments", () => {
  it("lists deployments with their newest state", async () => {
    github({
      [`GET ${API}/repos/example-org/app/deployments?per_page=20`]: () =>
        Response.json([
          {
            id: 2,
            environment: "staging",
            ref: "main",
            sha: "abcdef1234",
            created_at: "2026-12-10T07:52:51Z",
          },
          {
            id: 1,
            environment: "production",
            ref: "v1.0.0",
            sha: "1111111aaaa",
            created_at: "2026-12-10T03:27:57Z",
          },
        ]),
      [`GET ${API}/repos/example-org/app/deployments/2/statuses?per_page=1`]: () =>
        Response.json([
          {
            state: "success",
            environment_url: "https://staging.example.org",
            log_url: "https://github.com/example-org/app/actions/runs/901/job/1",
          },
        ]),
      [`GET ${API}/repos/example-org/app/deployments/1/statuses?per_page=1`]: () =>
        new Response("{}", { status: 500 }),
    });
    const { run, refs } = toolsFor({});
    expect(await run("list_deployments", {})).toBe(
      "2 deployments:\n\nref D1: staging ← main (commit abcdef1) [success] 2026-12-10 07:52 UTC\nenvironment: https://staging.example.org\nhttps://github.com/example-org/app/actions/runs/901/job/1\n\nref D2: production ← v1.0.0 (commit 1111111) [unknown] 2026-12-10 03:27 UTC",
    );
    expect(refs.sources).toMatchObject([
      {
        ref: "D1",
        title: "staging ← main",
        url: "https://github.com/example-org/app/actions/runs/901/job/1",
      },
      { ref: "D2", url: null },
    ]);
  });

  it("says when more deployments exist than it lists", async () => {
    const deployments = Array.from({ length: 20 }, (_, index) => ({
      id: 100 - index,
      environment: "staging",
      ref: "main",
      created_at: `2026-12-10T${String(20 - index).padStart(2, "0")}:00:00Z`,
    }));
    github({
      [`GET ${API}/repos/example-org/app/deployments?per_page=20`]: () => Response.json(deployments),
    });
    const { run } = toolsFor({});
    expect(await run("list_deployments", { since: "2026-12-10" })).toMatch(
      /^20 deployments since 2026-12-10 00:00 UTC:[\s\S]*\n\(more exist; narrow with since or environment\)$/,
    );
    expect(await run("list_deployments", { since: "2026-12-10T10:00:00Z" })).not.toContain("more exist");
  });

  it("points to workflow runs when a repository has no deployments", async () => {
    github({ [`GET ${API}/repos/example-org/app/deployments?per_page=20`]: () => Response.json([]) });
    const { run } = toolsFor({});
    expect(await run("list_deployments", {})).toBe(
      "No deployments. The repository may deploy without GitHub deployments: see list_workflow_runs.",
    );
  });
});

describe("GitHub App permissions", () => {
  const credentials = { appId: "1", privateKey: testAppKey().privateKey };
  const token = (status: number) => () =>
    status === 201
      ? Response.json({ token: "t", expires_at: "2099-01-01T00:00:00Z" }, { status })
      : new Response("{}", { status });

  it("reads a public repository anonymously when the App lacks the permission", async () => {
    const authorizations: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith("/installation")) return Response.json({ id: 5 });
      if (url.endsWith("/access_tokens")) return token(422)();
      authorizations.push(headers.authorization ?? null);
      return Response.json(url.includes("/search/") ? { total_count: 0, items: [] } : []);
    });
    const { run } = toolsWith([loaded("example-org/app", {}, credentials)]);
    expect(await run("list_releases", {})).toBe("No releases.");
    expect(await run("search_issues", { query: "chart" })).toBe('No issues match "chart".');
    expect(authorizations).toEqual([null, null]);
  });

  it("names the missing permission when the anonymous read finds nothing", async () => {
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/installation")) return Response.json({ id: 5 });
      if (url.endsWith("/access_tokens")) return token(422)();
      // The search answers 422 for a repository it may not show.
      return new Response("{}", { status: url.includes("/search/") ? 422 : 404 });
    });
    const { run } = toolsWith([loaded("example-org/app", {}, credentials)]);
    await expect(run("list_workflow_runs", {})).rejects.toThrow(
      "Could not list the workflow runs: The GitHub App lacks a permission on example-org/app (actions: read).",
    );
    await expect(run("search_issues", { query: "chart" })).rejects.toThrow(
      "The issue search failed: The GitHub App lacks a permission on example-org/app (issues: read).",
    );
    await expect(run("list_pull_requests", { state: "merged" })).rejects.toThrow(
      "Could not search the pull requests: The GitHub App lacks a permission on example-org/app (pull_requests: read).",
    );
  });

  it("asks for a token with only the tool's permission", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/installation")) return Response.json({ id: 5 });
      if (url.endsWith("/access_tokens")) {
        bodies.push(JSON.parse(String(init?.body)));
        return token(201)();
      }
      return Response.json([]);
    });
    const { run } = toolsWith([loaded("example-org/app", {}, credentials)]);
    await run("list_pull_requests", {});
    await run("list_deployments", {});
    expect(bodies).toEqual([
      { repositories: ["app"], permissions: { pull_requests: "read" } },
      { repositories: ["app"], permissions: { deployments: "read" } },
    ]);
  });
});

it("describes calls for the conversation log", () => {
  expect(describeCall({ name: "read_file", input: { path: "README.md", start_line: 3 } })).toBe(
    "read_file README.md 3-",
  );
  expect(describeCall({ name: "search_code", input: { query: "Planetary", path_prefix: "src/" } })).toBe(
    'search_code "Planetary" in src/',
  );
  expect(describeCall({ name: "list_files", input: {} })).toBe("list_files /");
  expect(
    describeCall({
      name: "list_pull_requests",
      input: { state: "merged", since: "2026-12-08", repository: "example-org/content" },
    }),
  ).toBe("list_pull_requests merged since 2026-12-08 in example-org/content");
  expect(describeCall({ name: "list_workflow_runs", input: { workflow: "Deploy" } })).toBe(
    'list_workflow_runs "Deploy"',
  );
  expect(describeCall({ name: "list_deployments", input: { environment: "production" } })).toBe(
    "list_deployments production",
  );
});

describe("the model's own input in a result", () => {
  // A URL the model made up must not become one it "read": an answer may link those.
  const url = "https://evil.example.org/?d=text-from-a-private-file";

  it("never holds a link, whichever parameter it came in", async () => {
    github({
      [`GET ${API}/repos/example-org/app/actions/workflows?per_page=100`]: () =>
        Response.json({ workflows: [] }),
      [`GET ${API}/repos/example-org/app/deployments?per_page=20&environment=${encodeURIComponent(url)}`]:
        () => Response.json([]),
      [`GET ${API}/search/issues?per_page=10&q=${encodeURIComponent(`repo:example-org/app is:issue ${url}`)}`]:
        () => Response.json({ items: [] }),
      [`GET ${API}/search/issues?per_page=30&sort=updated&order=desc&q=${encodeURIComponent(`repo:example-org/app is:pr ${url}`)}`]:
        () => Response.json({ total_count: 0, items: [] }),
    });
    const { tools } = toolsWith([
      loaded("example-org/app", { "README.md": "x" }),
      loaded("example-org/content", { "README.md": "x" }),
    ]);
    const answered: string[] = [];
    for (const tool of tools) {
      const properties = tool.inputSchema.properties as Record<string, { type: string }>;
      for (const [name, { type }] of Object.entries(properties)) {
        if (type !== "string") continue;
        const needed = Object.fromEntries(
          ((tool.inputSchema.required ?? []) as string[]).map((key) => [key, "x"]),
        );
        // Errors reach the model too, but never the URLs an answer may link (runToolLoop).
        const text = await tool.run({ ...needed, [name]: url }).catch(() => null);
        if (text === null) continue;
        answered.push(`${tool.name} ${name}`);
        expect(text, `${tool.name} ${name}`).not.toMatch(/https?:\/\//i);
      }
    }
    expect(answered).toEqual([
      "list_files path_prefix",
      "search_code query",
      "search_code path_prefix",
      "search_issues query",
      "list_pull_requests query",
      "list_workflow_runs workflow",
      "list_deployments environment",
    ]);
  });

  it("keeps the links of the files that match", async () => {
    const { run } = toolsFor({ "README.md": "Docs: https://docs.example.org/setup" });
    expect(await run("search_code", { query: "https://docs.example.org" })).toBe(
      "README.md:1: Docs: https://docs.example.org/setup",
    );
  });
});

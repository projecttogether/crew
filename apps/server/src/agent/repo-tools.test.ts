import { afterEach, describe, expect, it, vi } from "vitest";
import type { Snapshot } from "../github/snapshot";
import { RefBook, repositoryTools, describeCall, MAX_READ_CHARS } from "./repo-tools";
import { ToolInputError } from "./tool-loop";

const COMMIT = "abcdef0123456789abcdef0123456789abcdef01";

function snapshot(files: Record<string, string>): Snapshot {
  return {
    repository: "example-org/app",
    commit: COMMIT,
    branch: "main",
    fetchedAt: new Date(),
    files: new Map(Object.entries(files)),
    paths: Object.keys(files).sort(),
    truncated: false,
    access: "anonymous",
  };
}

function toolsFor(files: Record<string, string>) {
  const snap = snapshot(files);
  const refs = new RefBook(snap);
  const tools = repositoryTools({ owner: "example-org", name: "app", credentials: null }, snap, refs);
  const run = (name: string, input: unknown) => tools.find((tool) => tool.name === name)!.run(input);
  return { refs, run };
}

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

it("describes calls for the conversation log", () => {
  expect(describeCall({ name: "read_file", input: { path: "README.md", start_line: 3 } })).toBe(
    "read_file README.md 3-",
  );
  expect(describeCall({ name: "search_code", input: { query: "Planetary", path_prefix: "src/" } })).toBe(
    'search_code "Planetary" in src/',
  );
  expect(describeCall({ name: "list_files", input: {} })).toBe("list_files /");
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearInstallationTokensForTests } from "./app-auth";
import {
  CHECK_INTERVAL_MS,
  clearSnapshotsForTests,
  getSnapshot,
  keptPath,
  MAX_FILE_BYTES,
  repositoryStatus,
} from "./snapshot";
import { tarball, testAppKey, type TarItem } from "../test/github";

const SHA1 = "1111111111111111111111111111111111111111";
const SHA2 = "2222222222222222222222222222222222222222";
const API = "https://api.github.com/repos/example-org/app";
const DOWNLOAD = "https://codeload.example.org/example-org/app/tar.gz";
const repo = { owner: "example-org", name: "app", credentials: null };

type Call = { url: string; method: string; authorization: string | null; redirect: string | undefined };
let calls: Call[];
let commit: string;
let archives: Record<string, Buffer>;
let failCommits: number | null;
let defaultBranch: string;

const top = (sha: string) => `example-org-app-${sha.slice(0, 7)}`;
const files = (sha: string, items: TarItem[]) =>
  tarball(items.map((item) => ({ ...item, path: `${top(sha)}/${item.path}` })));

beforeEach(() => {
  clearSnapshotsForTests();
  clearInstallationTokensForTests();
  calls = [];
  commit = SHA1;
  failCommits = null;
  defaultBranch = "main";
  archives = {
    [SHA1]: files(SHA1, [
      { path: "README.md", content: "# Example app\nPlanetary boundaries.\n" },
      { path: "docs/VISION.md", content: "The vision.\n" },
      { path: "node_modules/lib/index.js", content: "ignored" },
      { path: "dist/app.js", content: "ignored" },
      { path: "package-lock.json", content: "{}" },
      { path: "Gemfile.lock", content: "ignored" },
      { path: "logo.png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]) },
      { path: "latin1.txt", content: Buffer.from([0x63, 0x61, 0x66, 0xe9]) },
      { path: "big.txt", content: "a".repeat(MAX_FILE_BYTES + 1) },
    ]),
    [SHA2]: files(SHA2, [{ path: "README.md", content: "# Version 2\n" }]),
  };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({
      url,
      method,
      authorization: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
    });
    if (url === API) return Response.json({ default_branch: defaultBranch });
    if (url === `${API}/commits/${defaultBranch}`) {
      if (failCommits !== null) return new Response("{}", { status: failCommits });
      return new Response(commit);
    }
    const tarballPath = /\/tarball\/([0-9a-f]+)$/.exec(url);
    if (tarballPath)
      return new Response(null, { status: 302, headers: { location: `${DOWNLOAD}/${tarballPath[1]}` } });
    if (url.startsWith(`${DOWNLOAD}/`))
      return new Response(new Uint8Array(archives[url.slice(DOWNLOAD.length + 1)]!));
    if (url === `${API}/installation`) return Response.json({ id: 5 });
    if (url === "https://api.github.com/app/installations/5/access_tokens")
      return Response.json({
        token: "token-for-app",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    return new Response("{}", { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("keptPath", () => {
  it("leaves out dependencies, build output, git data and lock files", () => {
    expect(keptPath("src/app.ts")).toBe(true);
    expect(keptPath("packages/web/node_modules/x/index.js")).toBe(false);
    expect(keptPath("build/out.js")).toBe(false);
    expect(keptPath("vendor/lib.rb")).toBe(false);
    expect(keptPath(".git/config")).toBe(false);
    expect(keptPath("yarn.lock")).toBe(false);
    expect(keptPath("pnpm-lock.yaml")).toBe(false);
  });
});

describe("getSnapshot", () => {
  it("downloads the default branch's newest commit and keeps its text files", async () => {
    const snapshot = await getSnapshot(repo);
    expect(snapshot).toMatchObject({
      repository: "example-org/app",
      commit: SHA1,
      branch: "main",
      access: "anonymous",
    });
    expect(snapshot.paths).toEqual(["README.md", "docs/VISION.md"]);
    expect(snapshot.files.get("README.md")).toContain("Planetary");
    expect(calls.map((call) => call.url)).toEqual([
      API,
      `${API}/commits/main`,
      `${API}/tarball/${SHA1}`,
      `${DOWNLOAD}/${SHA1}`,
    ]);
    expect(calls[2]!.redirect).toBe("manual");
    expect(calls.every((call) => call.authorization === null)).toBe(true);
  });

  it("checks for a new commit at most every 10 minutes and downloads only a new one", async () => {
    const start = Date.now();
    await getSnapshot(repo, start);
    calls = [];
    await getSnapshot(repo, start + CHECK_INTERVAL_MS - 1);
    expect(calls).toEqual([]);
    await getSnapshot(repo, start + CHECK_INTERVAL_MS);
    expect(calls.map((call) => call.url)).toEqual([API, `${API}/commits/main`]);
    commit = SHA2;
    calls = [];
    const newer = await getSnapshot(repo, start + 2 * CHECK_INTERVAL_MS);
    expect(newer.commit).toBe(SHA2);
    expect(newer.files.get("README.md")).toBe("# Version 2\n");
    expect(calls.map((call) => call.url)).toEqual([
      API,
      `${API}/commits/main`,
      `${API}/tarball/${SHA2}`,
      `${DOWNLOAD}/${SHA2}`,
    ]);
  });

  it("asks GitHub once for simultaneous requests", async () => {
    const [a, b] = await Promise.all([getSnapshot(repo), getSnapshot(repo)]);
    expect(a).toBe(b);
    expect(calls.filter((call) => call.url === `${API}/commits/main`)).toHaveLength(1);
  });

  it("keeps the last good snapshot when a refresh fails, and shows the error", async () => {
    const start = Date.now();
    await getSnapshot(repo, start);
    failCommits = 502;
    const kept = await getSnapshot(repo, start + CHECK_INTERVAL_MS);
    expect(kept.commit).toBe(SHA1);
    const status = await repositoryStatus({
      ...repo,
      contextFiles: ["docs/VISION.md", "docs/", "CONTEXT.md"],
    });
    expect(status).toMatchObject({
      repository: "example-org/app",
      commit: SHA1,
      files: 2,
      access: "anonymous",
      error: "GitHub returned an error (HTTP 502)",
      contextFiles: [
        { path: "docs/VISION.md", files: 1 },
        { path: "docs/", files: 1 },
        { path: "CONTEXT.md", files: 0 },
      ],
    });
  });

  it("follows a new default branch", async () => {
    const start = Date.now();
    await getSnapshot(repo, start);
    defaultBranch = "trunk";
    commit = SHA2;
    const newer = await getSnapshot(repo, start + CHECK_INTERVAL_MS);
    expect(newer).toMatchObject({ branch: "trunk", commit: SHA2 });
    defaultBranch = "main";
    calls = [];
    const renamed = await getSnapshot(repo, start + 2 * CHECK_INTERVAL_MS);
    expect(renamed).toMatchObject({ branch: "main", commit: SHA2 });
    expect(calls.some((call) => call.url.includes("/tarball/"))).toBe(false);
  });

  it("forgets the copy when GitHub no longer lets it read the repository", async () => {
    const start = Date.now();
    await getSnapshot(repo, start);
    failCommits = 404;
    await expect(getSnapshot(repo, start + CHECK_INTERVAL_MS)).rejects.toMatchObject({ code: "not_found" });
    expect(await repositoryStatus({ ...repo, contextFiles: ["README.md"] })).toMatchObject({
      commit: null,
      files: null,
      contextFiles: [{ path: "README.md", files: null }],
    });
  });

  it("starts over when the GitHub App changes", async () => {
    const start = Date.now();
    expect((await getSnapshot(repo, start)).access).toBe("anonymous");
    const credentials = { appId: "1", privateKey: testAppKey().privateKey };
    expect((await getSnapshot({ ...repo, credentials }, start + 1)).access).toBe("app");
    // Also while a check with the other access is still running.
    clearSnapshotsForTests();
    const anonymous = getSnapshot(repo, start);
    expect((await getSnapshot({ ...repo, credentials }, start)).access).toBe("app");
    expect((await anonymous).access).toBe("anonymous");
  });

  it("explains a repository it cannot find, and waits a minute before asking again", async () => {
    failCommits = 404;
    await expect(getSnapshot(repo)).rejects.toMatchObject({
      code: "not_found",
      message: "example-org/app was not found. If it is private, install the GitHub App on it.",
    });
    const count = calls.length;
    await expect(getSnapshot(repo)).rejects.toMatchObject({ code: "not_found" });
    expect(calls).toHaveLength(count);
    expect(await repositoryStatus({ ...repo, contextFiles: [] })).toMatchObject({
      commit: null,
      files: null,
      error: expect.stringContaining("was not found"),
    });
  });

  it("reads through the GitHub App, without sending its token to the download address", async () => {
    const snapshot = await getSnapshot({
      ...repo,
      credentials: { appId: "1", privateKey: testAppKey().privateKey },
    });
    expect(snapshot.access).toBe("app");
    const api = calls.filter((call) => call.url.startsWith(API) && !call.url.endsWith("/installation"));
    expect(api.every((call) => call.authorization === "Bearer token-for-app")).toBe(true);
    expect(calls.find((call) => call.url.startsWith(DOWNLOAD))?.authorization).toBeNull();
  });

  it("reads anonymously when the App is not installed on the repository", async () => {
    const credentials = { appId: "1", privateKey: testAppKey().privateKey };
    vi.stubGlobal(
      "fetch",
      ((original) => async (input: string | URL, init?: RequestInit) =>
        String(input) === `${API}/installation`
          ? new Response("{}", { status: 404 })
          : original(input, init))(globalThis.fetch),
    );
    const snapshot = await getSnapshot({ ...repo, credentials });
    expect(snapshot.access).toBe("anonymous");
  });
});

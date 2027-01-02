import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { RepositoryStatus } from "@crew/shared/api/github";
import { logger } from "../logger";
import { installationToken, type GithubAppCredentials, type TokenPermissions } from "./app-auth";
import { GithubError, githubFetch, githubJson, networkError, responseError } from "./client";
import { TarReader, type TarEntry } from "./tar";

/** A repository as an agent reads it: through the GitHub App, or anonymously (credentials null). */
export type GithubRepository = { owner: string; name: string; credentials: GithubAppCredentials | null };

/** The text files of a repository's default branch at one commit. */
export type Snapshot = {
  /** `owner/name` */
  repository: string;
  commit: string;
  branch: string;
  fetchedAt: Date;
  /** Text by path, relative to the repository's root. */
  files: Map<string, string>;
  /** The paths, sorted. */
  paths: string[];
  /** Files were left out because the snapshot reached MAX_TOTAL_BYTES. */
  truncated: boolean;
  access: "app" | "anonymous";
};

/** How often a snapshot is checked for a newer commit, at most. */
export const CHECK_INTERVAL_MS = 10 * 60_000;
/** After a failure, the next try waits this long (rate limits). */
const RETRY_AFTER_FAILURE_MS = 60_000;
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
/** The archive as unpacked, binaries included; larger ones are refused. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
/** Time limit of the archive download (the API calls have 20 seconds each). */
const DOWNLOAD_TIMEOUT_MS = 60_000;

const SKIPPED_FOLDERS = new Set([".git", "node_modules", "dist", "build", "vendor"]);
const LOCK_FILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "bun.lockb",
  "go.sum",
]);

/** Whether a path (relative to the repository's root) may be kept: no build output, dependencies or lock files. */
export function keptPath(path: string): boolean {
  const parts = path.split("/");
  const base = parts.at(-1) ?? "";
  if (!base || parts.some((part) => SKIPPED_FOLDERS.has(part))) return false;
  return !LOCK_FILES.has(base) && !base.endsWith(".lock");
}

/** A file's text: valid UTF-8 without NUL bytes, or null for a binary. */
function textOf(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * Reads a gzipped tarball as GitHub sends it (every path under one top
 * folder) into text files, within the limits.
 */
export async function readTarball(
  body: AsyncIterable<Uint8Array>,
): Promise<{ files: Map<string, string>; truncated: boolean }> {
  const files = new Map<string, string>();
  let total = 0;
  let truncated = false;
  const relative = (entry: TarEntry) => entry.path.split("/").slice(1).join("/");
  const reader = new TarReader(
    (entry) => {
      const path = relative(entry);
      if (!keptPath(path) || entry.size > MAX_FILE_BYTES) return false;
      if (total + entry.size > MAX_TOTAL_BYTES) {
        truncated = true;
        return false;
      }
      return true;
    },
    (entry, data) => {
      const text = textOf(data);
      if (text === null) return;
      total += data.length;
      files.set(relative(entry), text);
    },
  );
  const source = Readable.from(body, { objectMode: false });
  const gunzip = createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  let unpacked = 0;
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      unpacked += chunk.length;
      if (unpacked > MAX_ARCHIVE_BYTES)
        throw new GithubError("too_large", "The repository is larger than 1 GB unpacked");
      reader.push(chunk);
      if (reader.finished) break;
    }
  } catch (error) {
    if (error instanceof GithubError) throw error;
    if (error instanceof Error && "code" in error && String(error.code).startsWith("Z_"))
      throw new GithubError("unavailable", "GitHub sent an archive that could not be read");
    throw networkError(error);
  } finally {
    source.destroy();
    gunzip.destroy();
  }
  if (!reader.finished) throw new GithubError("unavailable", "GitHub sent an incomplete archive");
  return { files, truncated };
}

export type Access = { authorization: string | null; kind: "app" | "anonymous" };

/**
 * How to read a repository: an installation token of the GitHub App with
 * `permissions`, or anonymously when there is no App or it is not installed
 * there (public repositories, GitHub's unauthenticated rate limits).
 */
export async function repositoryAccess(
  repo: GithubRepository,
  permissions: TokenPermissions,
): Promise<Access> {
  if (!repo.credentials) return { authorization: null, kind: "anonymous" };
  try {
    const token = await installationToken(repo.credentials, repo.owner, repo.name, permissions);
    return { authorization: `Bearer ${token}`, kind: "app" };
  } catch (error) {
    if (error instanceof GithubError && error.code === "not_installed")
      return { authorization: null, kind: "anonymous" };
    throw error;
  }
}

/**
 * The name `repository` (`owner/name`) has on GitHub now: GitHub leads a
 * renamed repository's old name to it. Null when there is none to be found
 * with the access to `repo`, such as another private repository.
 */
export async function currentName(repo: GithubRepository, repository: string): Promise<string | null> {
  const access = await repositoryAccess(repo, { metadata: "read" });
  const found = await githubJson<{ full_name?: unknown }>({
    path: `/repos/${repository}`,
    authorization: access.authorization,
  }).catch((error: unknown) => {
    if (error instanceof GithubError && error.code === "not_found") return null;
    throw error;
  });
  return typeof found?.full_name === "string" ? found.full_name : null;
}

export function notFoundMessage(repo: GithubRepository, access: Access): string {
  const name = `${repo.owner}/${repo.name}`;
  return access.kind === "app"
    ? `${name} was not found`
    : `${name} was not found. If it is private, install the GitHub App on it.`;
}

async function download(repo: GithubRepository, commit: string, access: Access) {
  const path = `/repos/${repo.owner}/${repo.name}/tarball/${commit}`;
  const first = await githubFetch({ path, authorization: access.authorization, redirect: "manual" });
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    await first.body?.cancel().catch(() => undefined);
    const location = first.headers.get("location");
    if (!location?.startsWith("https://"))
      throw new GithubError("unavailable", "GitHub sent no download address for the repository");
    // The address carries its own access; the token stays with GitHub's API.
    try {
      response = await fetch(location, {
        headers: { "user-agent": "crew" },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      throw networkError(error);
    }
  }
  if (!response.ok) throw await responseError(response, notFoundMessage(repo, access));
  if (!response.body) throw new GithubError("unavailable", "GitHub sent an empty archive");
  return readTarball(response.body as AsyncIterable<Uint8Array>);
}

type CacheEntry = {
  snapshot: Snapshot | null;
  /** The GitHub App the snapshot was read with; null for anonymous access. */
  appId: string | null;
  /** When the last check or download succeeded. */
  checkedAt: number;
  failedAt: number | null;
  error: GithubError | null;
  inflight: Promise<Snapshot> | null;
};

/** One snapshot per repository and process. */
const cache = new Map<string, CacheEntry>();

/** Tests only: forget every snapshot. */
export function clearSnapshotsForTests() {
  cache.clear();
}

const keyOf = (repo: GithubRepository) => `${repo.owner}/${repo.name}`.toLowerCase();

async function refresh(repo: GithubRepository, entry: CacheEntry, now: number): Promise<Snapshot> {
  try {
    const access = await repositoryAccess(repo, { contents: "read" });
    const notFound = notFoundMessage(repo, access);
    const base = `/repos/${repo.owner}/${repo.name}`;
    // Looked up on every check: the default branch may have changed.
    const { default_branch: branch } = await githubJson<{ default_branch: string }>(
      { path: base, authorization: access.authorization },
      notFound,
    );
    const response = await githubFetch({
      path: `${base}/commits/${encodeURIComponent(branch)}`,
      authorization: access.authorization,
      accept: "application/vnd.github.sha",
    });
    if (!response.ok) throw await responseError(response, notFound);
    const commit = (await response.text()).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new GithubError("unavailable", "GitHub sent no commit");
    let snapshot = entry.snapshot;
    // Same commit under a new default branch: only the name changes.
    if (snapshot && snapshot.commit === commit) snapshot.branch = branch;
    if (!snapshot || snapshot.commit !== commit) {
      const { files, truncated } = await download(repo, commit, access);
      snapshot = {
        repository: `${repo.owner}/${repo.name}`,
        commit,
        branch,
        fetchedAt: new Date(now),
        files,
        paths: [...files.keys()].sort(),
        truncated,
        access: access.kind,
      };
      entry.snapshot = snapshot;
    }
    entry.checkedAt = now;
    entry.failedAt = null;
    entry.error = null;
    return snapshot;
  } catch (error) {
    const failure =
      error instanceof GithubError ? error : new GithubError("unavailable", "Could not read the repository");
    if (!(error instanceof GithubError)) {
      logger.error({ name: error instanceof Error ? error.name : "unknown" }, "repository snapshot failed");
    }
    entry.error = failure;
    entry.failedAt = now;
    // GitHub denies access (App uninstalled, repository private or gone): forget the copy.
    if (failure.code === "not_found" || failure.code === "authentication" || failure.code === "permission")
      entry.snapshot = null;
    if (entry.snapshot) return entry.snapshot;
    throw failure;
  }
}

/**
 * The newest snapshot of a repository's default branch. Checks for a newer
 * commit at most every 10 minutes, one check per repository at a time; a
 * failed check keeps the last good snapshot.
 */
export function getSnapshot(repo: GithubRepository, now = Date.now()): Promise<Snapshot> {
  const key = keyOf(repo);
  const appId = repo.credentials?.appId ?? null;
  let entry = cache.get(key);
  // A new or removed GitHub App starts over: the old copy may hold what the new access cannot read.
  if (!entry || entry.appId !== appId) {
    entry = { snapshot: null, appId, checkedAt: 0, failedAt: null, error: null, inflight: null };
    cache.set(key, entry);
  }
  if (entry.inflight) return entry.inflight;
  if (entry.snapshot && now - entry.checkedAt < CHECK_INTERVAL_MS) return Promise.resolve(entry.snapshot);
  if (entry.failedAt !== null && now - entry.failedAt < RETRY_AFTER_FAILURE_MS) {
    return entry.snapshot ? Promise.resolve(entry.snapshot) : Promise.reject(entry.error!);
  }
  const current = entry;
  current.inflight = refresh(repo, current, now).finally(() => {
    current.inflight = null;
  });
  return current.inflight;
}

/**
 * How many text files of a snapshot each context file names: 1 or 0 for a
 * file, the files in it for a folder (a path ending in `/`).
 */
export function contextFileMatches(
  snapshot: Pick<Snapshot, "paths" | "files">,
  contextFiles: string[],
): { path: string; matches: string[] }[] {
  return contextFiles.map((path) => ({
    path,
    matches: path.endsWith("/")
      ? snapshot.paths.filter((candidate) => candidate.startsWith(path))
      : snapshot.files.has(path)
        ? [path]
        : [],
  }));
}

/** What this process knows of a repository, after a check (for the agent page). */
export async function repositoryStatus(
  repo: GithubRepository & { contextFiles: string[] },
): Promise<RepositoryStatus> {
  let error: string | null = null;
  try {
    await getSnapshot(repo);
  } catch (caught) {
    error = caught instanceof GithubError ? caught.message : "Could not read the repository";
  }
  const found = cache.get(keyOf(repo));
  // Another GitHub App's entry (the App changed meanwhile) says nothing about this access.
  const entry = found?.appId === (repo.credentials?.appId ?? null) ? found : undefined;
  const snapshot = entry?.snapshot ?? null;
  return {
    repository: `${repo.owner}/${repo.name}`,
    commit: snapshot?.commit ?? null,
    branch: snapshot?.branch ?? null,
    fetchedAt: snapshot ? snapshot.fetchedAt.toISOString() : null,
    files: snapshot ? snapshot.paths.length : null,
    truncated: snapshot?.truncated ?? false,
    access: snapshot?.access ?? null,
    error: error ?? entry?.error?.message ?? null,
    contextFiles: snapshot
      ? contextFileMatches(snapshot, repo.contextFiles).map((item) => ({
          path: item.path,
          files: item.matches.length,
        }))
      : repo.contextFiles.map((path) => ({ path, files: null })),
  };
}

import { readLimited } from "../core/read-limited";

/** GitHub's REST API. */
export const GITHUB_API_URL = "https://api.github.com";
/** The API version every request asks for. */
const API_VERSION = "2022-11-28";
/** Time limit of one GitHub request. */
export const GITHUB_TIMEOUT_MS = 20_000;
/** Longest JSON response read from the API. */
const MAX_JSON_BYTES = 5 * 1024 * 1024;

/**
 * Why a GitHub call failed, in words an admin can act on. Never carries a
 * response body, a token or a key.
 */
export class GithubError extends Error {
  constructor(
    readonly code:
      | "not_configured"
      | "invalid_key"
      | "authentication"
      /** The App's installation was not granted a permission the request needs. */
      | "permission"
      | "not_installed"
      | "not_found"
      | "rate_limited"
      | "too_large"
      | "timeout"
      | "unprocessable"
      | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "GithubError";
  }
}

export type GithubRequest = {
  method?: "GET" | "POST";
  /** A path of the API (`/repos/…`) or a whole URL. */
  path: string;
  /** `Bearer …` for the App's JWT or an installation token; none for anonymous calls. */
  authorization?: string | null;
  accept?: string;
  body?: unknown;
  /** "manual" returns redirects instead of following them (tarball downloads). */
  redirect?: "follow" | "manual";
  timeoutMs?: number;
};

/** The headers every GitHub request sends. */
export function githubHeaders(authorization?: string | null, accept = "application/vnd.github+json") {
  const headers: Record<string, string> = {
    accept,
    "user-agent": "crew",
    "x-github-api-version": API_VERSION,
  };
  if (authorization) headers.authorization = authorization;
  return headers;
}

/** Sends a request; network failures and timeouts become a GithubError. */
export async function githubFetch(request: GithubRequest): Promise<Response> {
  const url = request.path.startsWith("https://") ? request.path : `${GITHUB_API_URL}${request.path}`;
  const headers = githubHeaders(request.authorization, request.accept);
  if (request.body !== undefined) headers["content-type"] = "application/json";
  try {
    return await fetch(url, {
      method: request.method ?? "GET",
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      redirect: request.redirect ?? "follow",
      signal: AbortSignal.timeout(request.timeoutMs ?? GITHUB_TIMEOUT_MS),
    });
  } catch (error) {
    throw networkError(error);
  }
}

export function networkError(error: unknown): GithubError {
  if (error instanceof GithubError) return error;
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError"))
    return new GithubError("timeout", "GitHub did not answer in time");
  return new GithubError("unavailable", "Could not reach GitHub");
}

/**
 * The error for a response that is not OK. `notFound` is the message for a
 * 404, which depends on what was asked for.
 */
export async function responseError(response: Response, notFound: string): Promise<GithubError> {
  await response.body?.cancel().catch(() => undefined);
  const status = response.status;
  if (
    status === 429 ||
    (status === 403 && response.headers.get("x-ratelimit-remaining") === "0") ||
    (status === 403 && response.headers.has("retry-after"))
  ) {
    return new GithubError(
      "rate_limited",
      "GitHub's rate limit was reached. Set up the GitHub App for higher limits, or wait.",
    );
  }
  if (status === 401)
    return new GithubError("authentication", "GitHub rejected the GitHub App's credentials");
  if (status === 403)
    return new GithubError("authentication", "The GitHub App lacks a permission for this (HTTP 403)");
  if (status === 404) return new GithubError("not_found", notFound);
  if (status === 422) return new GithubError("unprocessable", "GitHub refused the request (HTTP 422)");
  return new GithubError("unavailable", `GitHub returned an error (HTTP ${status})`);
}

/** A JSON response of at most 5 MB; anything else is a GithubError. */
export async function githubJson<T>(request: GithubRequest, notFound = "Not found on GitHub"): Promise<T> {
  const response = await githubFetch(request);
  if (!response.ok) throw await responseError(response, notFound);
  const body = await readLimited(response, MAX_JSON_BYTES).catch((error: unknown) => {
    throw networkError(error);
  });
  if (!body) throw new GithubError("too_large", "GitHub's response was larger than 5 MB");
  try {
    return JSON.parse(body.toString("utf8")) as T;
  } catch {
    throw new GithubError("unavailable", "GitHub returned a response that is not JSON");
  }
}

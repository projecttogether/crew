import { installationToken, type GithubAppCredentials, type TokenPermissions } from "./app-auth";
import { GithubError, githubJson } from "./client";

/** The label of each kind of issue (GitHub's default labels). */
export const ISSUE_LABELS = { feature: "enhancement", bug: "bug", documentation: "documentation" } as const;
export type IssueKind = keyof typeof ISSUE_LABELS;

/** The installation token that creates an issue may do that and nothing else. */
export const ISSUE_WRITE_PERMISSIONS: TokenPermissions = { issues: "write", metadata: "read" };

export type CreatedIssue = { number: number; url: string };

/**
 * Creates an issue in `repository` (`owner/name`) with an installation token
 * of the GitHub App for that one repository. One request, never retried: a
 * GithubError when the App is not set up, not installed there, lacks the
 * permission, or GitHub does not answer in time (the issue may exist then).
 */
export async function createIssue(
  credentials: GithubAppCredentials | null,
  repository: string,
  issue: { title: string; body: string; kind: IssueKind },
): Promise<CreatedIssue> {
  if (!credentials) throw new GithubError("not_configured", "Creating issues needs the GitHub App");
  const [owner, name] = repository.split("/");
  if (!owner || !name) throw new GithubError("not_found", `${repository} is not a repository`);
  const token = await installationToken(credentials, owner, name, ISSUE_WRITE_PERMISSIONS);
  const created = await githubJson<{ number?: unknown; html_url?: unknown }>(
    {
      method: "POST",
      path: `/repos/${owner}/${name}/issues`,
      authorization: `Bearer ${token}`,
      body: { title: issue.title, body: issue.body, labels: [ISSUE_LABELS[issue.kind]] },
    },
    `${repository} was not found`,
  );
  const url = typeof created.html_url === "string" ? created.html_url : "";
  if (typeof created.number !== "number" || !url.startsWith("https://github.com/")) {
    throw new GithubError("unavailable", "GitHub's answer named no issue");
  }
  return { number: created.number, url };
}

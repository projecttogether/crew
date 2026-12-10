import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { GithubError, githubJson } from "./client";

/** The GitHub App, as stored in the settings (the key decrypted). */
export type GithubAppCredentials = { appId: string; privateKey: string };

/** What an installation token may do: reading for snapshots and tools, `issues: write` only to create an issue. */
export type TokenPermissions = Partial<
  Record<"contents" | "issues" | "metadata" | "pull_requests" | "actions" | "deployments", "read" | "write">
>;

/** A key GitHub gave for a GitHub App: a PEM text with an RSA private key. */
export function parsePrivateKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not RSA");
    return key;
  } catch {
    throw new GithubError(
      "invalid_key",
      "The private key is not a GitHub App key. Paste the whole .pem file GitHub gave you.",
    );
  }
}

/**
 * The key's fingerprint as GitHub shows it on the App's page ("SHA256:…"):
 * the SHA-256 of its public key. Not a secret: it tells which key is stored.
 */
export function keyFingerprint(pem: string): string {
  const der = createPublicKey(parsePrivateKey(pem)).export({ type: "spki", format: "der" });
  return `SHA256:${createHash("sha256").update(der).digest("base64")}`;
}

const base64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

/**
 * The App's JSON Web Token (RS256): issued a minute ago against clock drift,
 * valid for nine minutes (GitHub allows ten).
 */
export function appJwt(credentials: GithubAppCredentials, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: credentials.appId }),
  );
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    parsePrivateKey(credentials.privateKey),
  );
  return `${header}.${payload}.${base64url(signature)}`;
}

type CachedToken = { token: string; expiresAt: number };

/** Installation tokens by App, repository and permissions, until 5 minutes before they expire. */
const tokens = new Map<string, CachedToken>();
const REFRESH_BEFORE_MS = 5 * 60_000;

/** Tests only: forget the cached tokens. */
export function clearInstallationTokensForTests() {
  tokens.clear();
}

function cacheKey(credentials: GithubAppCredentials, repository: string, permissions: TokenPermissions) {
  const key = createHash("sha256").update(credentials.privateKey).digest("hex");
  const scope = Object.entries(permissions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, level]) => `${name}:${level}`)
    .join(",");
  return `${credentials.appId}\n${key}\n${repository.toLowerCase()}\n${scope}`;
}

/**
 * A token of the App's installation on one repository, limited to that
 * repository and to `permissions`. A GithubError `not_installed` when the App
 * is not installed there.
 */
export async function installationToken(
  credentials: GithubAppCredentials,
  owner: string,
  name: string,
  permissions: TokenPermissions,
  now = Date.now(),
): Promise<string> {
  const key = cacheKey(credentials, `${owner}/${name}`, permissions);
  const cached = tokens.get(key);
  if (cached && cached.expiresAt - REFRESH_BEFORE_MS > now) return cached.token;
  const jwt = `Bearer ${appJwt(credentials, now)}`;
  const installation = await githubJson<{ id: number }>(
    { path: `/repos/${owner}/${name}/installation`, authorization: jwt },
    `The GitHub App is not installed on ${owner}/${name}`,
  ).catch((error: unknown) => {
    if (error instanceof GithubError && error.code === "not_found")
      throw new GithubError("not_installed", error.message);
    throw error;
  });
  const created = await githubJson<{ token: string; expires_at: string }>(
    {
      method: "POST",
      path: `/app/installations/${installation.id}/access_tokens`,
      authorization: jwt,
      body: { repositories: [name], permissions },
    },
    `The GitHub App's installation on ${owner}/${name} was not found`,
  ).catch((error: unknown) => {
    // GitHub refuses a token with permissions the installation was not granted.
    if (error instanceof GithubError && error.code === "unprocessable") {
      const wanted = Object.entries(permissions)
        .map(([permission, level]) => `${permission}: ${level}`)
        .join(", ");
      throw new GithubError(
        "permission",
        `The GitHub App lacks a permission on ${owner}/${name} (${wanted}). Grant it in the App's settings on GitHub and accept it for the installation.`,
      );
    }
    throw error;
  });
  const expiresAt = Date.parse(created.expires_at);
  tokens.set(key, {
    token: created.token,
    expiresAt: Number.isNaN(expiresAt) ? now + 60 * 60_000 : expiresAt,
  });
  return created.token;
}

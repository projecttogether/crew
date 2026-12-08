import { Hono } from "hono";
import {
  githubSettingsUpdateSchema,
  type GithubCheckResult,
  type GithubSettings,
  type GithubSettingsUpdate,
} from "@crew/shared/api/github";
import { getDb } from "../db/client";
import { encryptSecret } from "../core/crypto";
import { audit } from "../core/audit";
import { notifyConfigChanged } from "../core/config-events";
import { getGithubCredentials, getStoredGithub, putStoredGithub, type StoredGithub } from "../core/settings";
import type { Actor } from "../auth/principal";
import type { AppEnv } from "../http/env";
import { validationError } from "../http/errors";
import { jsonBody, requireAdmin } from "../http/middleware";
import { appJwt, keyFingerprint } from "../github/app-auth";
import { GithubError, githubJson } from "../github/client";
import { logger } from "../logger";

function toSettings(stored: StoredGithub): GithubSettings {
  return {
    appId: stored.appId,
    hasPrivateKey: Boolean(stored.privateKeyEncrypted),
    privateKeyFingerprint: stored.privateKeyEncrypted ? stored.privateKeyFingerprint : null,
  };
}

/** Installations the check looks at, and repositories it lists. */
const MAX_INSTALLATIONS = 10;
const MAX_REPOSITORIES = 200;

// ---------------------------------------------------------------------------
// Service: the admin page's routes and `cli settings … github` call these.
// ---------------------------------------------------------------------------

export async function readGithub(): Promise<GithubSettings> {
  return toSettings(await getStoredGithub(getDb()));
}

export async function saveGithub(actor: Actor, input: GithubSettingsUpdate): Promise<GithubSettings> {
  let fingerprint: string | null = null;
  if (input.privateKey !== undefined) {
    try {
      fingerprint = keyFingerprint(input.privateKey);
    } catch (error) {
      if (error instanceof GithubError) throw validationError({ privateKey: error.message });
      throw error;
    }
  }
  const stored = await getDb().transaction(async (tx) => {
    const next: StoredGithub = { ...(await getStoredGithub(tx)) };
    const changed: string[] = [];
    if (input.appId !== undefined && input.appId !== next.appId) {
      next.appId = input.appId;
      changed.push("App ID");
    }
    if (input.privateKey !== undefined) {
      next.privateKeyEncrypted = encryptSecret(input.privateKey);
      next.privateKeyFingerprint = fingerprint;
      changed.push("private key");
    }
    await putStoredGithub(tx, next);
    if (changed.length > 0) {
      await audit(tx, actor, {
        action: "github.updated",
        entityType: "github",
        summary: `Changed the GitHub App: ${changed.join(", ")}`,
      });
    }
    await notifyConfigChanged(tx);
    return next;
  });
  return toSettings(stored);
}

const failed = (message: string, started: number | null): GithubCheckResult => ({
  ok: false,
  message,
  latencyMs: started === null ? null : Math.round(performance.now() - started),
  appName: null,
  repositories: [],
  truncated: false,
});

/** The page's check: GitHub accepts the App, and the repositories its installations can reach. */
export async function checkGithub(): Promise<GithubCheckResult> {
  const credentials = await getGithubCredentials(getDb());
  if (!credentials) return failed("Enter the App ID and the private key first", null);
  const started = performance.now();
  try {
    const jwt = `Bearer ${appJwt(credentials)}`;
    const app = await githubJson<{ name?: string; slug?: string }>(
      { path: "/app", authorization: jwt },
      "GitHub does not know this App ID",
    );
    const installations = await githubJson<{ id: number }[]>({
      path: "/app/installations?per_page=100",
      authorization: jwt,
    });
    const repositories: string[] = [];
    let truncated = installations.length > MAX_INSTALLATIONS;
    for (const installation of installations.slice(0, MAX_INSTALLATIONS)) {
      const { token } = await githubJson<{ token: string }>({
        method: "POST",
        path: `/app/installations/${installation.id}/access_tokens`,
        authorization: jwt,
        body: { permissions: { metadata: "read" } },
      });
      const page = await githubJson<{ total_count: number; repositories: { full_name: string }[] }>({
        path: "/installation/repositories?per_page=100",
        authorization: `Bearer ${token}`,
      });
      repositories.push(...page.repositories.map((repository) => repository.full_name));
      if (page.total_count > page.repositories.length) truncated = true;
    }
    const listed = [...new Set(repositories)].sort((a, b) => a.localeCompare(b)).slice(0, MAX_REPOSITORIES);
    if (repositories.length > MAX_REPOSITORIES) truncated = true;
    return {
      ok: true,
      message:
        listed.length === 0
          ? "GitHub accepts the App, but it is not installed on any repository yet"
          : "GitHub accepts the App",
      latencyMs: Math.round(performance.now() - started),
      appName: app.name ?? app.slug ?? null,
      repositories: listed,
      truncated,
    };
  } catch (error) {
    if (error instanceof GithubError) {
      logger.info({ code: error.code }, "GitHub check failed");
      return failed(error.message, started);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Routes (admins only)
// ---------------------------------------------------------------------------

const router = new Hono<AppEnv>();

router.get("/github", async (c) => {
  requireAdmin(c);
  return c.json(await readGithub());
});

router.patch("/github", async (c) => {
  const actor = requireAdmin(c);
  const input = await jsonBody(c, githubSettingsUpdateSchema);
  return c.json(await saveGithub(actor, input));
});

router.post("/github/check", async (c) => {
  requireAdmin(c);
  return c.json(await checkGithub());
});

export default router;

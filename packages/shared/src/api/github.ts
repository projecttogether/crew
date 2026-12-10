import { z } from "zod";
import { checkResultSchema } from "./common";

/** The GitHub App the agents read repositories with. Keys are write-only. */
export const githubSettingsSchema = z.object({
  /** The App ID from the App's settings page. */
  appId: z.string().nullable(),
  hasPrivateKey: z.boolean(),
  /** The stored key's fingerprint, as GitHub lists it on the App's page ("SHA256:…"). */
  privateKeyFingerprint: z.string().nullable(),
});
export type GithubSettings = z.infer<typeof githubSettingsSchema>;

/** Omitted fields stay; the key is write-only. */
export const githubSettingsUpdateSchema = z.object({
  appId: z
    .string()
    .trim()
    .regex(/^\d{1,12}$/, "The App ID is a number, e.g. 123456")
    .optional(),
  privateKey: z
    .string()
    .trim()
    .max(20_000)
    .regex(
      /^-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+-----END (?:RSA )?PRIVATE KEY-----$/,
      "Paste the whole private key file (.pem), from -----BEGIN to -----END",
    )
    .optional(),
});
export type GithubSettingsUpdate = z.infer<typeof githubSettingsUpdateSchema>;

/** The check: whether GitHub accepts the App, and the repositories its installations can reach. */
export const githubCheckResultSchema = checkResultSchema.extend({
  appName: z.string().nullable(),
  /** `owner/name`, sorted. */
  repositories: z.array(z.string()),
  /** More repositories than listed. */
  truncated: z.boolean(),
});
export type GithubCheckResult = z.infer<typeof githubCheckResultSchema>;

/**
 * What a process knows of a Product Owner agent's repository: the snapshot
 * it read (the default branch's newest commit), or why it could not.
 */
export const repositoryStatusSchema = z.object({
  repository: z.string(),
  /** The commit the snapshot is of; null before the first download. */
  commit: z.string().nullable(),
  branch: z.string().nullable(),
  /** When the snapshot was downloaded. */
  fetchedAt: z.string().nullable(),
  /** Text files in the snapshot. */
  files: z.number().int().nullable(),
  /** Text files left out because the snapshot reached its size limit. */
  truncated: z.boolean(),
  /** How it reads the repository: through the GitHub App, or anonymously (public repositories). */
  access: z.enum(["app", "anonymous"]).nullable(),
  /** Why the last download or check failed; the snapshot before it stays in use. */
  error: z.string().nullable(),
  /**
   * The agent's context files of this repository: how many text files of the
   * snapshot each one names (a folder may name several, 0 when none), or
   * null before the first download.
   */
  contextFiles: z.array(z.object({ path: z.string(), files: z.number().int().nullable() })),
});
export type RepositoryStatus = z.infer<typeof repositoryStatusSchema>;

/** A Product Owner's repositories as a process reads them: the product repository first. */
export const repositoryStatusListSchema = z.object({ items: z.array(repositoryStatusSchema) });
export type RepositoryStatusList = z.infer<typeof repositoryStatusListSchema>;

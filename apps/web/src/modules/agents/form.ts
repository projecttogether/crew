import { z } from "zod";
import {
  agentInputSchema,
  contextFileSchema,
  githubRepositorySchema,
  sameRepository,
  DEFAULT_CONTEXT_FILES,
  DEFAULT_ESCALATION_MESSAGE,
  DEFAULT_HEADLINE_MESSAGE,
  DEFAULT_INSTRUCTIONS,
  type Agent,
  type AgentInput,
  type AgentRole,
  type NoAnswerMode,
  type ReplyMode,
} from "@crew/shared/api/agents";

/** The agent form: text fields stay strings; the schema turns blanks into null. */
export type AgentFormValues = {
  role: AgentRole;
  name: string;
  enabled: boolean;
  instructions: string;
  providerId: string | null;
  model: string;
  fallbackProviderId: string | null;
  fallbackModel: string;
  replyMode: ReplyMode;
  followUpsInThreads: boolean;
  noAnswerMode: NoAnswerMode;
  escalationMessage: string;
  headlineThreads: boolean;
  headlineMessage: string;
  displayName: string;
  iconUrl: string;
  readImages: boolean;
  channels: string[];
  knowledgeSourceIds: string[];
  /** Product Owner: the product repository first (issue drafts go there), then the additional ones. */
  repositories: RepositoryFormValue[];
  watchThreads: boolean;
};

/** A repository of a Product Owner and its context files, as the form edits them. */
export type RepositoryFormValue = { repository: string; contextFiles: string[] };

const repositoryFormSchema = z.object({ repository: z.string(), contextFiles: z.array(z.string()) });

/**
 * The form's values as AgentInput: the first repository becomes
 * `githubRepository` and `contextFiles`, the others `additionalRepositories`.
 * A Product Owner's repositories are checked here, so that each problem
 * shows at its own field.
 */
export const agentFormSchema = z
  .object({ role: z.string(), repositories: z.array(repositoryFormSchema) })
  .loose()
  .superRefine((values, ctx) => {
    if (values.role !== "product_owner") return;
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path: ["repositories", ...path], message });
    values.repositories.forEach((entry, index) => {
      const name = entry.repository.trim();
      if (index === 0 && !name) {
        issue([0, "repository"], "Enter the product's repository, e.g. example-org/example-app");
      } else {
        const parsed = githubRepositorySchema.safeParse(name);
        if (!parsed.success) issue([index, "repository"], parsed.error.issues[0]?.message ?? "");
        else if (values.repositories.slice(0, index).some((other) => sameRepository(other.repository, name)))
          issue([index, "repository"], "This repository is listed twice");
      }
      entry.contextFiles.forEach((path, fileIndex) => {
        const parsed = contextFileSchema.safeParse(path);
        if (!parsed.success) issue([index, "contextFiles", fileIndex], parsed.error.issues[0]?.message ?? "");
      });
    });
  })
  .transform((values): unknown => {
    const { repositories, ...rest } = values;
    const [product, ...additional] = repositories;
    if (values.role !== "product_owner") {
      // A support agent keeps its product repository's context files for a later switch.
      const contextFiles = (product?.contextFiles ?? []).filter(
        (path) => contextFileSchema.safeParse(path).success,
      );
      return { ...rest, githubRepository: null, contextFiles, additionalRepositories: [] };
    }
    return {
      ...rest,
      githubRepository: product?.repository.trim() ?? "",
      contextFiles: product?.contextFiles ?? [],
      additionalRepositories: additional.map((entry) => ({
        repository: entry.repository.trim(),
        contextFiles: entry.contextFiles,
      })),
    };
  })
  .pipe(agentInputSchema);

/**
 * Values of a saved agent, or of a new one (off, default instructions,
 * escalation and headline message; a support agent unless `role` says otherwise).
 */
export function toFormValues(agent: Agent | null, role: AgentRole = "support"): AgentFormValues {
  if (!agent) {
    return {
      role,
      name: "",
      enabled: false,
      instructions: DEFAULT_INSTRUCTIONS,
      providerId: null,
      model: "",
      fallbackProviderId: null,
      fallbackModel: "",
      replyMode: "questions",
      followUpsInThreads: true,
      noAnswerMode: "escalate",
      escalationMessage: DEFAULT_ESCALATION_MESSAGE,
      headlineThreads: true,
      headlineMessage: DEFAULT_HEADLINE_MESSAGE,
      displayName: "",
      iconUrl: "",
      readImages: false,
      channels: [],
      knowledgeSourceIds: [],
      repositories: [{ repository: "", contextFiles: [...DEFAULT_CONTEXT_FILES] }],
      watchThreads: true,
    };
  }
  return {
    role: agent.role,
    name: agent.name,
    enabled: agent.enabled,
    instructions: agent.instructions,
    providerId: agent.providerId,
    model: agent.model,
    fallbackProviderId: agent.fallbackProviderId,
    fallbackModel: agent.fallbackModel ?? "",
    replyMode: agent.replyMode,
    followUpsInThreads: agent.followUpsInThreads,
    noAnswerMode: agent.noAnswerMode,
    escalationMessage: agent.escalationMessage,
    headlineThreads: agent.headlineThreads,
    headlineMessage: agent.headlineMessage,
    displayName: agent.displayName ?? "",
    iconUrl: agent.iconUrl ?? "",
    readImages: agent.readImages,
    channels: agent.channels.map((channel) => channel.id),
    knowledgeSourceIds: agent.knowledgeSourceIds,
    repositories: [
      { repository: agent.githubRepository ?? "", contextFiles: agent.contextFiles },
      ...agent.additionalRepositories.map((entry) => ({
        repository: entry.repository,
        contextFiles: entry.contextFiles,
      })),
    ],
    watchThreads: agent.watchThreads,
  };
}

/** The unsaved form values as an agent for the test console, or the first problem. */
export function draftFromValues(
  values: AgentFormValues,
): { ok: true; draft: AgentInput } | { ok: false; message: string } {
  const result = agentFormSchema.safeParse(values);
  if (result.success) return { ok: true, draft: result.data };
  return { ok: false, message: result.error.issues[0]?.message ?? "" };
}

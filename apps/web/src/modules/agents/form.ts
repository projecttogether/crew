import { z } from "zod";
import {
  agentInputSchema,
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
  githubRepository: string;
  /** One path per line. */
  contextFiles: string;
  watchThreads: boolean;
};

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** The form's values as AgentInput: the context files are the lines of a text field. */
export const agentFormSchema = z
  .object({ contextFiles: z.string() })
  .loose()
  .transform((values): unknown => ({ ...values, contextFiles: lines(values.contextFiles) }))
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
      githubRepository: "",
      contextFiles: DEFAULT_CONTEXT_FILES.join("\n"),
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
    githubRepository: agent.githubRepository ?? "",
    contextFiles: agent.contextFiles.join("\n"),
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

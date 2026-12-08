import type { z } from "zod";
import {
  generateJson,
  llmClient,
  LlmError,
  type ChatMessage,
  type ContentPart,
  type ImageInput,
  type ProviderConnection,
  type ToolRequest,
  type ToolResponse,
} from "../llm";
import { logger } from "../logger";

export type ModelTarget = { connection: ProviderConnection; model: string };

/**
 * Calls the main model and, when it fails or refuses, the fallback model,
 * which then answers the rest of the message. Counts the tokens.
 */
export class ModelCaller {
  private useFallback = false;
  provider: string | null = null;
  model: string | null = null;
  usedFallback = false;
  inputTokens = 0;
  outputTokens = 0;

  constructor(
    private readonly agent: { id: string | null; main: ModelTarget | null; fallback: ModelTarget | null },
  ) {}

  private async attempt<T>(
    run: (target: ModelTarget) => Promise<{ value: T; inputTokens: number; outputTokens: number }>,
  ): Promise<T> {
    const targets: { target: ModelTarget; fallback: boolean }[] = [];
    if (this.agent.main && !this.useFallback) targets.push({ target: this.agent.main, fallback: false });
    if (this.agent.fallback) targets.push({ target: this.agent.fallback, fallback: true });
    if (targets.length === 0) throw new LlmError("bad_request", "The agent has no model");
    let lastError: unknown;
    for (const { target, fallback } of targets) {
      try {
        const result = await run(target);
        this.inputTokens += result.inputTokens;
        this.outputTokens += result.outputTokens;
        this.provider = target.connection.name;
        this.model = target.model;
        if (fallback) {
          this.usedFallback = true;
          this.useFallback = true;
        }
        return result.value;
      } catch (error) {
        lastError = error;
        if (!fallback && this.agent.fallback) {
          logger.warn(
            { agentId: this.agent.id, code: error instanceof LlmError ? error.code : "unknown" },
            "main model failed; trying the fallback model",
          );
        }
      }
    }
    throw lastError;
  }

  /** A JSON object that `schema` validates (one correction round). */
  call<T>(
    request: {
      system: string;
      messages: ChatMessage[];
      schemaName: string;
      jsonSchema: Record<string, unknown>;
    },
    schema: z.ZodType<T>,
  ): Promise<T> {
    return this.attempt((target) =>
      generateJson(llmClient(target.connection), { ...request, model: target.model }, schema),
    );
  }

  /** One turn with tools. A refusal counts as a failure, so the fallback model takes over. */
  callTools(request: Omit<ToolRequest, "model">): Promise<ToolResponse> {
    return this.attempt(async (target) => {
      const response = await llmClient(target.connection).chatTools({ ...request, model: target.model });
      if (response.refused) {
        this.inputTokens += response.inputTokens;
        this.outputTokens += response.outputTokens;
        throw new LlmError("refused", "The model declined to answer");
      }
      return { value: response, inputTokens: response.inputTokens, outputTokens: response.outputTokens };
    });
  }
}

export function userMessage(text: string, images: ImageInput[]): ChatMessage {
  const content: ContentPart[] = [{ type: "text", text }];
  for (const image of images) content.push({ type: "image", image });
  return { role: "user", content };
}

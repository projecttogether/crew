import Anthropic from "@anthropic-ai/sdk";
import {
  MAX_RETRIES,
  REQUEST_TIMEOUT_MS,
  LlmError,
  type ChatResult,
  type JsonRequest,
  type LlmClient,
  type ProviderConnection,
  type ToolMessage,
  type ToolRequest,
  type ToolResponse,
} from "./types";

/** Room for adaptive thinking plus the answer; only the tokens used are billed. */
const MAX_TOKENS = 16_000;

function toContent(content: JsonRequest["messages"][number]["content"]): Anthropic.ContentBlockParam[] {
  return content.map((part): Anthropic.ContentBlockParam =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : {
          type: "image",
          source: { type: "base64", media_type: part.image.mediaType, data: part.image.data },
        },
  );
}

function toAnthropicMessages(request: JsonRequest): Anthropic.MessageParam[] {
  return request.messages.map((message) => ({ role: message.role, content: toContent(message.content) }));
}

/** Tool calls are `tool_use` blocks of the assistant; their results `tool_result` blocks of the next user turn. */
function toAnthropicToolMessages(messages: ToolMessage[]): Anthropic.MessageParam[] {
  return messages.map((message): Anthropic.MessageParam => {
    if (message.role === "user") return { role: "user", content: toContent(message.content) };
    if (message.role === "assistant") {
      const content: Anthropic.ContentBlockParam[] = [];
      if (message.text) content.push({ type: "text", text: message.text });
      for (const call of message.toolCalls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.input ?? {} });
      }
      return { role: "assistant", content };
    }
    return {
      role: "user",
      content: message.results.map((result): Anthropic.ToolResultBlockParam => ({
        type: "tool_result",
        tool_use_id: result.callId,
        content: result.content,
        ...(result.isError ? { is_error: true } : {}),
      })),
    };
  });
}

/**
 * Marks the end of the conversation so far for the prompt cache: the next turn
 * of a tool loop sends it all again, and the provider reads the cached part
 * faster and at a lower price.
 */
function withCacheBreakpoint(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content === "string") return messages;
  const block = last.content.at(-1);
  if (block?.type !== "text" && block?.type !== "image" && block?.type !== "tool_result") return messages;
  const marked = { ...block, cache_control: { type: "ephemeral" as const } };
  return [...messages.slice(0, -1), { role: "user", content: [...last.content.slice(0, -1), marked] }];
}

/** Every token of the prompt: `input_tokens` leaves out those written to or read from the cache. */
function inputTokens(usage: Anthropic.Usage): number {
  return usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

export function mapAnthropicError(error: unknown): LlmError {
  if (error instanceof LlmError) return error;
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError)
    return new LlmError("authentication", "The API key was rejected");
  if (error instanceof Anthropic.NotFoundError) return new LlmError("not_found", "The model was not found");
  if (error instanceof Anthropic.RateLimitError)
    return new LlmError("rate_limited", "The provider's rate limit was reached");
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new LlmError("timeout", "The provider did not answer in time");
  // Provider errors may quote prompts or credentials. Keep only the status.
  if (error instanceof Anthropic.BadRequestError)
    return new LlmError("bad_request", `The provider rejected the request (HTTP ${error.status})`);
  if (error instanceof Anthropic.APIConnectionError)
    return new LlmError("unavailable", "Could not reach the provider");
  if (error instanceof Anthropic.APIError)
    return new LlmError("unavailable", `The provider returned an error (${error.status ?? "no status"})`);
  return new LlmError("unavailable", "The model call failed");
}

/** A model that rejects a forced tool choice (`any` or a named tool), such as Claude Sonnet 5.5 and Opus 5.5. */
function isToolChoiceRejection(error: unknown): boolean {
  return error instanceof Anthropic.BadRequestError && /tool_choice/i.test(error.message);
}

/** Models (per API address) that rejected a forced tool choice, so the next requests skip the failing one. */
const autoChoiceModels = new Set<string>();

/** The instruction that takes the forced tool choice's place under `auto`. */
function toolInstruction(choice: ToolRequest["toolChoice"]): string {
  return choice === "any"
    ? "Reply only by calling one of the tools."
    : `Reply only by calling the ${choice.name} tool.`;
}

export function anthropicClient(connection: ProviderConnection): LlmClient {
  const client = new Anthropic({
    // Always explicit, so the SDK never picks up credentials from the environment.
    apiKey: connection.apiKey || "missing-api-key",
    ...(connection.baseUrl ? { baseURL: connection.baseUrl } : {}),
    // SDK logs may contain the model prompt or provider response.
    logLevel: "off",
    maxRetries: MAX_RETRIES,
    timeout: REQUEST_TIMEOUT_MS,
  });

  async function create(request: JsonRequest, structured: boolean): Promise<ChatResult> {
    const response = await client.messages.create({
      model: request.model,
      max_tokens: MAX_TOKENS,
      system: request.system,
      messages: toAnthropicMessages(request),
      ...(structured
        ? { output_config: { format: { type: "json_schema", schema: request.jsonSchema } } }
        : {}),
    });
    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    return {
      text,
      inputTokens: inputTokens(response.usage),
      outputTokens: response.usage.output_tokens,
      refused: response.stop_reason === "refusal",
    };
  }

  async function chatTools(request: ToolRequest, forced: boolean): Promise<ToolResponse> {
    const messages = toAnthropicToolMessages(request.messages);
    const response = await client.messages.create({
      model: request.model,
      max_tokens: MAX_TOKENS,
      system: forced ? request.system : `${request.system}\n\n${toolInstruction(request.toolChoice)}`,
      // A request for one named tool ends the loop, with other tools: nothing reads its cache.
      messages: request.toolChoice === "any" ? withCacheBreakpoint(messages) : messages,
      tools: request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
      })),
      tool_choice: !forced
        ? { type: "auto" }
        : request.toolChoice === "any"
          ? { type: "any" }
          : { type: "tool", name: request.toolChoice.name },
    });
    return {
      text: response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join(""),
      toolCalls: response.content
        .filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use")
        .map((block) => ({ id: block.id, name: block.name, input: block.input })),
      inputTokens: inputTokens(response.usage),
      outputTokens: response.usage.output_tokens,
      refused: response.stop_reason === "refusal",
    };
  }

  return {
    async chatTools(request) {
      const key = `${connection.baseUrl ?? ""} ${request.model}`;
      // Decided before sending: a request running at the same time may add the model meanwhile.
      const forced = !autoChoiceModels.has(key);
      try {
        return await chatTools(request, forced);
      } catch (error) {
        if (!forced || !isToolChoiceRejection(error)) throw mapAnthropicError(error);
        // The loop asks again when the model answers without a tool call.
        autoChoiceModels.add(key);
        try {
          return await chatTools(request, false);
        } catch (retryError) {
          throw mapAnthropicError(retryError);
        }
      }
    },
    async chatJson(request) {
      try {
        return await create(request, true);
      } catch (error) {
        // Older models have no structured outputs: ask for JSON in the prompt only.
        if (
          error instanceof Anthropic.BadRequestError &&
          /output_config|format|schema/i.test(error.message)
        ) {
          try {
            return await create(request, false);
          } catch (retryError) {
            throw mapAnthropicError(retryError);
          }
        }
        throw mapAnthropicError(error);
      }
    },
    async listModels() {
      try {
        const models: { id: string; name: string | null }[] = [];
        for await (const model of client.models.list({ limit: 100 })) {
          models.push({ id: model.id, name: model.display_name ?? null });
        }
        return models;
      } catch (error) {
        throw mapAnthropicError(error);
      }
    },
  };
}

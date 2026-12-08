import type { ProviderKind } from "@crew/shared/api/providers";

export type ImageInput = { mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string };

export type ContentPart = { type: "text"; text: string } | { type: "image"; image: ImageInput };

export type ChatMessage = { role: "user" | "assistant"; content: ContentPart[] };

export type JsonRequest = {
  model: string;
  system: string;
  messages: ChatMessage[];
  /** Name and JSON schema of the expected object (all properties required, no extra properties). */
  schemaName: string;
  jsonSchema: Record<string, unknown>;
};

export type ChatResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** The model declined (safety). */
  refused: boolean;
};

/** A tool the model may call; `inputSchema` is a JSON schema of its input object. */
export type ToolDefinition = { name: string; description: string; inputSchema: Record<string, unknown> };

/** A tool call of the model. `input` is the parsed arguments, or the raw text when they are not JSON. */
export type ToolCall = { id: string; name: string; input: unknown };

/** A conversation with tool calls, in a form both adapters translate. */
export type ToolMessage =
  | { role: "user"; content: ContentPart[] }
  | { role: "assistant"; text: string; toolCalls: ToolCall[] }
  | { role: "tool"; results: { callId: string; content: string; isError: boolean }[] };

export type ToolRequest = {
  model: string;
  system: string;
  messages: ToolMessage[];
  tools: ToolDefinition[];
  /** "any": the model must call one of the tools; a name: it must call that tool. */
  toolChoice: "any" | { name: string };
};

export type ToolResponse = {
  /** Text next to the tool calls (most models write none). */
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  refused: boolean;
};

export type ProviderConnection = {
  kind: ProviderKind;
  name: string;
  baseUrl: string | null;
  apiKey: string | null;
};

/** One provider API. Implementations never log keys or message texts. */
export interface LlmClient {
  chatJson(request: JsonRequest): Promise<ChatResult>;
  /** One model turn with tools: what the model wrote and the tools it called. */
  chatTools(request: ToolRequest): Promise<ToolResponse>;
  listModels(): Promise<{ id: string; name: string | null }[]>;
}

/** Why a model call failed, in words an admin can act on. Never contains secrets. */
export class LlmError extends Error {
  constructor(
    readonly code:
      | "authentication"
      | "rate_limited"
      | "unavailable"
      | "bad_request"
      | "not_found"
      | "refused"
      | "invalid_output"
      | "timeout",
    message: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

/** Timeout of one model request, and how often the SDK retries it. */
export const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_RETRIES = 1;

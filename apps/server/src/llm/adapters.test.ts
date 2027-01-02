import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { generateJson, llmClient, LlmError, extractJson } from "./index";

/** A local stand-in for the providers' HTTP APIs that records requests. */
type Handler = (path: string, body: Record<string, unknown>) => { status: number; body: unknown };
let server: Server;
let baseUrl: string;
let handler: Handler;
const requests: { path: string; body: Record<string, unknown>; headers: IncomingMessage["headers"] }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const body = data ? (JSON.parse(data) as Record<string, unknown>) : {};
      requests.push({ path: req.url ?? "", body, headers: req.headers });
      const reply = handler(req.url ?? "", body);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  requests.length = 0;
});

const schema = z.object({ ok: z.boolean() });
const request = {
  model: "test-model",
  system: "Be brief.",
  messages: [
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Hi" },
        { type: "image" as const, image: { mediaType: "image/png" as const, data: "iVBORw0KGgo=" } },
      ],
    },
  ],
  schemaName: "check",
  jsonSchema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
};

const completion = (content: string) => ({
  id: "c1",
  object: "chat.completion",
  created: 0,
  model: "test-model",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal: null } }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
});

describe("OpenAI-compatible adapter", () => {
  it("sends a JSON schema, the system prompt and images", async () => {
    handler = () => ({ status: 200, body: completion('{"ok": true}') });
    const client = llmClient({ kind: "openai", name: "OpenAI", baseUrl: `${baseUrl}/v1`, apiKey: "sk-test" });
    const result = await generateJson(client, request, schema);
    expect(result).toEqual({ value: { ok: true }, inputTokens: 10, outputTokens: 2 });
    const sent = requests[0]!;
    expect(sent.path).toBe("/v1/chat/completions");
    expect(sent.headers.authorization).toBe("Bearer sk-test");
    expect(sent.body).toMatchObject({
      model: "test-model",
      max_completion_tokens: 16000,
      response_format: { type: "json_schema", json_schema: { name: "check", strict: true } },
      messages: [
        { role: "system", content: "Be brief." },
        {
          role: "user",
          content: [
            { type: "text", text: "Hi" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
          ],
        },
      ],
    });
  });

  it("falls back to JSON mode, then to the prompt, when the API rejects structured output", async () => {
    handler = (_path, body) => {
      const format = body.response_format as { type?: string } | undefined;
      if (format)
        return {
          status: 400,
          body: { error: { message: `response_format ${format.type} is not supported` } },
        };
      return { status: 200, body: completion('Sure: ```json\n{"ok": false}\n```') };
    };
    const client = llmClient({
      kind: "openai_compatible",
      name: "vLLM",
      baseUrl: `${baseUrl}/v1`,
      apiKey: null,
    });
    const result = await generateJson(client, request, schema);
    expect(result.value).toEqual({ ok: false });
    expect(
      requests.map((sent) => (sent.body.response_format as { type?: string } | undefined)?.type ?? "none"),
    ).toEqual(["json_schema", "json_object", "none"]);
    expect(requests[0]!.body.max_tokens).toBe(4096);
    expect(requests[0]!.headers.authorization).toBe("Bearer none");
  });

  it("asks once more when the reply does not validate, then gives up", async () => {
    handler = () => ({ status: 200, body: completion('{"ok": "yes"}') });
    const client = llmClient({ kind: "mistral", name: "Mistral", baseUrl: `${baseUrl}/v1`, apiKey: "m" });
    const error = await generateJson(client, request, schema).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).code).toBe("invalid_output");
    expect(requests).toHaveLength(2);
    const retry = requests[1]!.body.messages as { role: string; content: unknown }[];
    expect(retry.at(-2)).toEqual({ role: "assistant", content: '{"ok": "yes"}' });
  });

  it("reads the answer of a Mistral reasoning model, which comes as thinking and text chunks", async () => {
    handler = () => ({
      status: 200,
      body: {
        ...completion(""),
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              tool_calls: null,
              content: [
                {
                  type: "thinking",
                  thinking: [{ type: "text", text: 'They want {"ok": false}.' }],
                  closed: true,
                },
                { type: "text", text: '{"ok":' },
                { type: "text", text: " true}" },
              ],
            },
          },
        ],
      },
    });
    const client = llmClient({ kind: "mistral", name: "Mistral", baseUrl: `${baseUrl}/v1`, apiKey: "m" });
    const result = await generateJson(client, request, schema);
    expect(result.value).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
  });

  it("lists only the models that can chat when the API says what each can do", async () => {
    handler = () => ({
      status: 200,
      body: {
        object: "list",
        data: [
          { id: "mistral-medium-latest", object: "model", capabilities: { completion_chat: true } },
          { id: "mistral-embed", object: "model", capabilities: { completion_chat: false, embedding: true } },
          { id: "voxtral-mini-tts-3", object: "model", capabilities: { completion_chat: false } },
          { id: "gpt-6", object: "model" },
        ],
      },
    });
    const client = llmClient({ kind: "mistral", name: "Mistral", baseUrl: `${baseUrl}/v1`, apiKey: "m" });
    expect(await client.listModels()).toEqual([
      { id: "gpt-6", name: null },
      { id: "mistral-medium-latest", name: null },
    ]);
  });

  it("maps a rejected key to an authentication error", async () => {
    handler = () => ({ status: 401, body: { error: { message: "bad key" } } });
    const client = llmClient({ kind: "openai", name: "OpenAI", baseUrl: `${baseUrl}/v1`, apiKey: "wrong" });
    const error = await generateJson(client, request, schema).catch((caught: unknown) => caught);
    expect((error as LlmError).code).toBe("authentication");
  });
});

describe("Anthropic adapter", () => {
  const message = (text: string, stopReason = "end_turn") => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "test-model",
    content: [{ type: "text", text }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 20, output_tokens: 5 },
  });

  it("sends structured output settings and images", async () => {
    handler = () => ({ status: 200, body: message('{"ok": true}') });
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "sk-ant-test" });
    const result = await generateJson(client, request, schema);
    expect(result).toEqual({ value: { ok: true }, inputTokens: 20, outputTokens: 5 });
    const sent = requests[0]!;
    expect(sent.path).toBe("/v1/messages");
    // SDK 1.x sends the key as a bearer token.
    expect(sent.headers["x-api-key"] ?? sent.headers.authorization).toMatch(/^(Bearer )?sk-ant-test$/);
    expect(sent.body).toMatchObject({
      model: "test-model",
      max_tokens: 16000,
      system: "Be brief.",
      output_config: { format: { type: "json_schema", schema: request.jsonSchema } },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Hi" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
          ],
        },
      ],
    });
    expect(sent.body).not.toHaveProperty("temperature");
  });

  it("reports a refusal", async () => {
    handler = () => ({ status: 200, body: message("", "refusal") });
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    const error = await generateJson(client, request, schema).catch((caught: unknown) => caught);
    expect((error as LlmError).code).toBe("refused");
  });

  it("retries without structured output when a model lacks it", async () => {
    handler = (_path, body) =>
      body.output_config
        ? {
            status: 400,
            body: {
              type: "error",
              error: { type: "invalid_request_error", message: "output_config.format is not supported" },
            },
          }
        : { status: 200, body: message('{"ok": true}') };
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    expect((await generateJson(client, request, schema)).value).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
  });
});

it.each(["openai", "anthropic"] as const)("omits private provider details from %s errors", async (kind) => {
  handler = () => ({ status: 400, body: { error: { message: "Echoed private question" } } });
  const client = llmClient({ kind, name: kind, baseUrl, apiKey: "test" });
  await expect(generateJson(client, request, schema)).rejects.toMatchObject({
    code: "bad_request",
    message: "The provider rejected the request (HTTP 400)",
  });
});

it.each(["openai", "anthropic"] as const)("keeps %s SDK debug logging off", async (kind) => {
  handler = () => ({ status: 400, body: { error: { message: "Private model input" } } });
  vi.stubEnv(kind === "openai" ? "OPENAI_LOG" : "ANTHROPIC_LOG", "debug");
  const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
  try {
    const client = llmClient({ kind, name: kind, baseUrl, apiKey: "test" });
    await expect(generateJson(client, request, schema)).rejects.toMatchObject({ code: "bad_request" });
    expect(debug).not.toHaveBeenCalled();
  } finally {
    debug.mockRestore();
    vi.unstubAllEnvs();
  }
});

describe("extractJson", () => {
  it("finds the object in fenced or chatty replies", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(extractJson('Answer: {"a":3} done')).toEqual({ a: 3 });
    expect(() => extractJson("nothing")).toThrow();
  });
});

describe("tool calling", () => {
  const tools = [
    {
      name: "read_file",
      description: "Reads a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    { name: "final_answer", description: "The answer.", inputSchema: { type: "object", properties: {} } },
  ];
  const history = [
    { role: "user" as const, content: [{ type: "text" as const, text: "What is it?" }] },
    {
      role: "assistant" as const,
      text: "",
      toolCalls: [{ id: "call_1", name: "read_file", input: { path: "README.md" } }],
    },
    {
      role: "tool" as const,
      results: [{ callId: "call_1", content: "<tool_result>…</tool_result>", isError: false }],
    },
  ];
  const toolRequest = {
    model: "test-model",
    system: "Be brief.",
    messages: history,
    tools,
    toolChoice: "any" as const,
  };

  it("OpenAI-compatible: sends tools, history and tool results, and reads the calls", async () => {
    handler = () => ({
      status: 200,
      body: {
        ...completion(""),
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: [
                {
                  id: "call_2",
                  type: "function",
                  function: { name: "final_answer", arguments: '{"status":"answered"}' },
                },
                { id: "call_3", type: "function", function: { name: "read_file", arguments: "{not json" } },
              ],
            },
          },
        ],
      },
    });
    const client = llmClient({ kind: "mistral", name: "Mistral", baseUrl: `${baseUrl}/v1`, apiKey: "m" });
    const response = await client.chatTools(toolRequest);
    expect(response).toEqual({
      text: "",
      toolCalls: [
        { id: "call_2", name: "final_answer", input: { status: "answered" } },
        { id: "call_3", name: "read_file", input: "{not json" },
      ],
      inputTokens: 10,
      outputTokens: 2,
      refused: false,
    });
    expect(requests[0]!.body).toMatchObject({
      tool_choice: "required",
      tools: [
        {
          type: "function",
          function: { name: "read_file", description: "Reads a file.", parameters: tools[0]!.inputSchema },
        },
        { type: "function", function: { name: "final_answer" } },
      ],
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: [{ type: "text", text: "What is it?" }] },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"README.md"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "<tool_result>…</tool_result>" },
      ],
    });
  });

  it("OpenAI-compatible: reads the text next to the tool calls of a Mistral reasoning model", async () => {
    handler = () => ({
      status: 200,
      body: {
        ...completion(""),
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: [{ type: "text", text: "I should read it." }], closed: true },
                { type: "text", text: "Let me look." },
              ],
              tool_calls: [
                {
                  id: "abc123XYZ",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"a"}' },
                },
              ],
            },
          },
        ],
      },
    });
    const client = llmClient({ kind: "mistral", name: "Mistral", baseUrl: `${baseUrl}/v1`, apiKey: "m" });
    const response = await client.chatTools(toolRequest);
    expect(response).toMatchObject({
      text: "Let me look.",
      toolCalls: [{ id: "abc123XYZ", name: "read_file", input: { path: "a" } }],
    });
  });

  it("OpenAI-compatible: names the one tool, and falls back to auto when the API rejects tool_choice", async () => {
    handler = (_path, body) =>
      typeof body.tool_choice === "object"
        ? { status: 400, body: { error: { message: "tool_choice must be one of auto, none" } } }
        : { status: 200, body: completion("Here is my answer.") };
    const client = llmClient({
      kind: "openai_compatible",
      name: "vLLM",
      baseUrl: `${baseUrl}/v1`,
      apiKey: null,
    });
    const response = await client.chatTools({ ...toolRequest, toolChoice: { name: "final_answer" } });
    expect(response).toMatchObject({ text: "Here is my answer.", toolCalls: [] });
    expect(requests.map((sent) => sent.body.tool_choice)).toEqual([
      { type: "function", function: { name: "final_answer" } },
      "auto",
    ]);
  });

  it("Anthropic: sends tool_use and tool_result blocks and reads the calls", async () => {
    handler = () => ({
      status: 200,
      body: {
        id: "msg_2",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [
          { type: "text", text: "Let me look." },
          { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "docs/VISION.md" } },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 30, output_tokens: 8 },
      },
    });
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    const response = await client.chatTools({ ...toolRequest, toolChoice: { name: "read_file" } });
    expect(response).toEqual({
      text: "Let me look.",
      toolCalls: [{ id: "toolu_2", name: "read_file", input: { path: "docs/VISION.md" } }],
      inputTokens: 30,
      outputTokens: 8,
      refused: false,
    });
    expect(requests[0]!.body).toMatchObject({
      system: "Be brief.",
      tool_choice: { type: "tool", name: "read_file" },
      tools: [
        { name: "read_file", description: "Reads a file.", input_schema: tools[0]!.inputSchema },
        { name: "final_answer" },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "What is it?" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "README.md" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "<tool_result>…</tool_result>" }],
        },
      ],
    });
    // A forced tool ends the loop: nothing is written to the prompt cache.
    expect(JSON.stringify(requests[0]!.body)).not.toContain("cache_control");
    await client.chatTools(toolRequest);
    expect(requests[1]!.body.tool_choice).toEqual({ type: "any" });
  });

  it("Anthropic: counts the tokens written to and read from the prompt cache", async () => {
    handler = () => ({
      status: 200,
      body: {
        id: "msg_4",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [{ type: "tool_use", id: "toolu_4", name: "final_answer", input: {} }],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: {
          input_tokens: 3,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 4000,
          output_tokens: 8,
        },
      },
    });
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    const response = await client.chatTools(toolRequest);
    expect(response.inputTokens).toBe(4203);
  });

  // As in Anthropic's documentation ("Prompt caching", read on 2027-01-02): explicit
  // breakpoints, `{ type: "ephemeral" }` on the last block of a growing conversation; a later request
  // reads what an earlier one wrote only when tools, system, tool choice and every block before match.
  it("Anthropic: sends the documented cache breakpoint, and the next turn repeats the cached part exactly", async () => {
    handler = () => ({
      status: 200,
      body: {
        id: "msg_5",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [{ type: "tool_use", id: "toolu_5", name: "final_answer", input: {} }],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 8 },
      },
    });
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    await client.chatTools({ ...toolRequest, messages: history.slice(0, 1) });
    await client.chatTools(toolRequest);

    const common = {
      model: "test-model",
      max_tokens: 16000,
      system: "Be brief.",
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
      })),
      tool_choice: { type: "any" },
    } satisfies Partial<Anthropic.MessageCreateParams>;
    const first: Anthropic.MessageCreateParams = {
      ...common,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "What is it?", cache_control: { type: "ephemeral" } }],
        },
      ],
    };
    const second: Anthropic.MessageCreateParams = {
      ...common,
      messages: [
        { role: "user", content: [{ type: "text", text: "What is it?" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "README.md" } }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: "<tool_result>…</tool_result>",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ],
    };
    expect(requests.map((sent) => sent.body)).toEqual([first, second]);
  });

  /** An Anthropic model that rejects a forced tool choice and calls final_answer under auto. */
  const rejectsForcedChoice: Handler = (_path, body) =>
    (body.tool_choice as { type: string }).type === "auto"
      ? {
          status: 200,
          body: {
            id: "msg_3",
            type: "message",
            role: "assistant",
            model: "claude-no-forced-choice",
            content: [
              { type: "tool_use", id: "toolu_3", name: "final_answer", input: { status: "answered" } },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 30, output_tokens: 8 },
          },
        }
      : {
          status: 400,
          body: {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: 'tool_choice: type "tool" and "any" are not supported for this model.',
            },
          },
        };

  it("Anthropic: falls back to auto with an instruction when the model rejects a forced tool choice", async () => {
    handler = rejectsForcedChoice;
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    const request = { ...toolRequest, model: "claude-no-forced-choice" };
    const response = await client.chatTools({ ...request, toolChoice: { name: "final_answer" } });
    expect(response.toolCalls).toEqual([
      { id: "toolu_3", name: "final_answer", input: { status: "answered" } },
    ]);
    expect(requests.map((sent) => sent.body.tool_choice)).toEqual([
      { type: "tool", name: "final_answer" },
      { type: "auto" },
    ]);
    expect(requests[1]!.body.system).toBe("Be brief.\n\nReply only by calling the final_answer tool.");
    // The model is remembered: the next request goes straight to auto.
    await client.chatTools(request);
    expect(requests).toHaveLength(3);
    expect(requests[2]!.body).toMatchObject({
      tool_choice: { type: "auto" },
      system: "Be brief.\n\nReply only by calling one of the tools.",
    });
  });

  it("Anthropic: retries each concurrent request that was sent with a forced tool choice", async () => {
    handler = rejectsForcedChoice;
    const request = { ...toolRequest, model: "claude-concurrent-requests" };
    const connection = { kind: "anthropic" as const, name: "Anthropic", baseUrl, apiKey: "k" };
    const responses = await Promise.all([
      llmClient(connection).chatTools(request),
      llmClient(connection).chatTools(request),
    ]);
    expect(responses.map((response) => response.toolCalls[0]?.name)).toEqual([
      "final_answer",
      "final_answer",
    ]);
    expect(
      requests.filter((sent) => (sent.body.tool_choice as { type: string }).type === "auto"),
    ).toHaveLength(2);
  });

  it("Anthropic: keeps other 400 errors", async () => {
    handler = () => ({
      status: 400,
      body: { type: "error", error: { type: "invalid_request_error", message: "messages: too long" } },
    });
    const client = llmClient({ kind: "anthropic", name: "Anthropic", baseUrl, apiKey: "k" });
    await expect(client.chatTools(toolRequest)).rejects.toMatchObject({ code: "bad_request" });
    expect(requests).toHaveLength(1);
  });

  it.each(["openai", "anthropic"] as const)("maps %s errors as for JSON calls", async (kind) => {
    handler = () => ({ status: 401, body: { error: { message: "bad key" } } });
    const client = llmClient({
      kind,
      name: kind,
      baseUrl: kind === "openai" ? `${baseUrl}/v1` : baseUrl,
      apiKey: "x",
    });
    await expect(client.chatTools(toolRequest)).rejects.toMatchObject({ code: "authentication" });
  });
});

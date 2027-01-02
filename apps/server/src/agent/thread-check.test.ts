import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SEARCH_API_CONFIG } from "@crew/shared/api/knowledge";
import {
  setLlmClientFactoryForTests,
  LlmError,
  type JsonRequest,
  type ProviderConnection,
  type ToolRequest,
} from "../llm";
import { clearSnapshotsForTests } from "../github/snapshot";
import { tarball } from "../test/github";
import type { AgentRuntime } from "./pipeline";
import { replyFor } from "./reply";
import { runThreadCheck } from "./thread-check";
import { FINAL_ANSWER } from "./tool-loop";

const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const API = "https://api.github.com/repos/example-org/app";

type ToolTurn = { id: string; name: string; input: unknown }[];
let gateReply: Record<string, unknown>;
let toolTurns: ToolTurn[];
let jsonCalls: JsonRequest[];
let toolCalls: ToolRequest[];

const connection: ProviderConnection = { kind: "openai", name: "Main", baseUrl: null, apiKey: "k" };

function agent(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "App PO",
    enabled: true,
    role: "product_owner",
    instructions: "Know the app.",
    replyMode: "questions",
    followUpsInThreads: false,
    noAnswerMode: "silent",
    escalationMessage: "",
    headlineThreads: false,
    headlineMessage: "",
    displayName: null,
    iconUrl: null,
    readImages: false,
    channelIds: ["C0PRODUCT"],
    main: { connection, model: "main-model" },
    fallback: null,
    sources: [],
    repository: {
      owner: "example-org",
      name: "app",
      credentials: null,
      contextFiles: ["docs/VISION.md"],
    },
    additionalRepositories: [],
    watchThreads: true,
    ...overrides,
  };
}

const messages = [
  { author: "person 1", text: "Could the chart export as PDF?" },
  { author: "person 2", text: "Customers keep asking for it." },
];

beforeEach(() => {
  clearSnapshotsForTests();
  gateReply = { speak: false, reason: "Nothing to add" };
  toolTurns = [];
  jsonCalls = [];
  toolCalls = [];
  setLlmClientFactoryForTests(() => ({
    async chatJson(request) {
      jsonCalls.push(request);
      return { text: JSON.stringify(gateReply), inputTokens: 100, outputTokens: 10, refused: false };
    },
    async chatTools(request) {
      toolCalls.push(request);
      const turn = toolTurns.shift();
      if (!turn) throw new LlmError("unavailable", "no tool turn configured");
      return { text: "", inputTokens: 50, outputTokens: 5, refused: false, toolCalls: turn };
    },
    async listModels() {
      return [];
    },
  }));
  const archive = tarball([
    { path: "example-org-app-abcdef0/docs/VISION.md", content: "Reports are shared as links.\n" },
    { path: "example-org-app-abcdef0/src/export.ts", content: "export const formats = ['png'];\n" },
  ]);
  vi.stubGlobal("fetch", async (request: string | URL) => {
    const url = String(request);
    if (url === API) return Response.json({ default_branch: "main" });
    if (url === `${API}/commits/main`) return new Response(SHA);
    if (url === `${API}/tarball/${SHA}`)
      return new Response(null, { status: 302, headers: { location: "https://codeload.example.org/a.tgz" } });
    if (url === "https://codeload.example.org/a.tgz") return new Response(new Uint8Array(archive));
    return new Response("{}", { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setLlmClientFactoryForTests(null);
});

describe("runThreadCheck", () => {
  it("stays silent when the gate finds nothing to add, without tools", async () => {
    const result = await runThreadCheck({ agent: agent(), messages });
    expect(result).toMatchObject({
      outcome: "silent",
      reason: "Nothing to add",
      answer: null,
      model: "main-model",
    });
    expect(toolCalls).toHaveLength(0);
    expect(jsonCalls).toHaveLength(1);
    expect(jsonCalls[0]!.schemaName).toBe("gate");
    const prompt = JSON.stringify(jsonCalls[0]!.messages);
    expect(prompt).toContain("Reports are shared as links.");
    expect(prompt).toContain("[person 1] Could the chart export as PDF?");
    expect(prompt).toContain("[person 2] Customers keep asking for it.");
    expect(replyFor(result, agent(), null)).toBeNull();
  });

  it("writes a note with the tools when the gate speaks, linking only the cited refs", async () => {
    gateReply = { speak: true, reason: "A concrete feature request" };
    toolTurns = [
      [{ id: "1", name: "read_file", input: { path: "src/export.ts" } }],
      [
        {
          id: "2",
          name: FINAL_ANSWER,
          input: {
            status: "note",
            note: "Export knows only PNG today. Mention me with 'create an issue' and I'll draft it.",
            citedRefs: ["F2", "F7"],
          },
        },
      ],
    ];
    const result = await runThreadCheck({ agent: agent(), messages });
    expect(result).toMatchObject({
      outcome: "note",
      reason: "A concrete feature request",
      citedRefs: ["F2"],
      searchQueries: ["read_file src/export.ts"],
      usage: { inputTokens: 200, outputTokens: 20 },
    });
    expect(toolCalls[0]!.system).toContain("At most about 120 words");
    expect(replyFor(result, agent(), null)?.text).toBe(
      "Export knows only PNG today. Mention me with 'create an issue' and I'll draft it.\n\n" +
        `:page_facing_up: <https://github.com/example-org/app/blob/${SHA}/src/export.ts#L1-L1|src/export.ts>`,
    );
  });

  it("searches the knowledge for the newest message, only once the gate speaks", async () => {
    const repository = fetch;
    const searches: string[] = [];
    vi.stubGlobal("fetch", async (request: string | URL, init?: RequestInit) => {
      if (/github\.com|codeload/.test(String(request))) return repository(request, init);
      searches.push(String(init?.body ?? request));
      return Response.json({
        results: [{ title: "Exports", url: "https://kb.example.org/exports", text: "PDF is planned." }],
      });
    });
    const sources = [{ id: "s1", name: "KB", config: DEFAULT_SEARCH_API_CONFIG, secret: "t" }];
    await runThreadCheck({ agent: agent({ sources }), messages });
    expect(searches).toHaveLength(0);

    gateReply = { speak: true, reason: "The handbook covers it" };
    toolTurns = [
      [
        {
          id: "1",
          name: FINAL_ANSWER,
          input: { status: "note", note: "PDF is planned.", citedRefs: ["S1", "S1", "S4"] },
        },
      ],
    ];
    const result = await runThreadCheck({ agent: agent({ sources }), messages });
    expect(searches).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: "note",
      citedRefs: ["S1"],
      searchQueries: ["Customers keep asking for it."],
      sourcesFound: 2,
    });
    expect(JSON.stringify(toolCalls[0]!.messages[0])).toContain("PDF is planned.");
  });

  it("stays silent when the note step finds nothing new", async () => {
    gateReply = { speak: true, reason: "Maybe related issues" };
    toolTurns = [[{ id: "1", name: FINAL_ANSWER, input: { status: "silent", note: "", citedRefs: [] } }]];
    expect(await runThreadCheck({ agent: agent(), messages })).toMatchObject({
      outcome: "silent",
      reason: "Maybe related issues",
      citedRefs: [],
    });
  });

  it("reports an error when the repository cannot be read, without a model call", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
    const result = await runThreadCheck({ agent: agent(), messages });
    expect(result).toMatchObject({ outcome: "error" });
    expect(result.error).toContain("example-org/app was not found");
    expect(jsonCalls).toHaveLength(0);
  });
});

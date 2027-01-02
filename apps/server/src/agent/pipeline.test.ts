import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SEARCH_API_CONFIG } from "@crew/shared/api/knowledge";
import {
  setLlmClientFactoryForTests,
  LlmError,
  type ChatResult,
  type JsonRequest,
  type LlmClient,
  type ProviderConnection,
  type ToolRequest,
} from "../llm";
import { clearSnapshotsForTests } from "../github/snapshot";
import { tarball } from "../test/github";
import { FINAL_ANSWER } from "./tool-loop";
import { runPipeline, type AgentRuntime } from "./pipeline";
import { replyFor } from "./reply";

type Reply = Record<string, unknown> | Error;
type ToolTurn = { id: string; name: string; input: unknown }[];
let toolTurns: ToolTurn[] = [];

/** Fake models: replies by provider name and request schema ("triage" or "answer"). */
function fakeModels(replies: Record<string, { triage?: Reply; answer?: Reply }>) {
  const calls: { provider: string; request: JsonRequest }[] = [];
  setLlmClientFactoryForTests((connection: ProviderConnection): LlmClient => ({
    async chatJson(request): Promise<ChatResult> {
      calls.push({ provider: connection.name, request });
      const reply = replies[connection.name]?.[request.schemaName as "triage" | "answer"];
      if (!reply) throw new LlmError("unavailable", "no reply configured");
      if (reply instanceof Error) throw reply;
      return { text: JSON.stringify(reply), inputTokens: 100, outputTokens: 10, refused: false };
    },
    async chatTools(request) {
      calls.push({
        provider: connection.name,
        request: { ...request, schemaName: "tools", schema: {} } as never,
      });
      const turn = toolTurns.shift();
      if (!turn) throw new LlmError("unavailable", "no tool turn configured");
      return { text: "", inputTokens: 50, outputTokens: 5, refused: false, toolCalls: turn };
    },
    async listModels() {
      return [];
    },
  }));
  return calls;
}

const connection = (name: string): ProviderConnection => ({
  kind: "openai",
  name,
  baseUrl: null,
  apiKey: "k",
});

function agent(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "IT support",
    enabled: true,
    role: "support",
    instructions: "Answer IT questions.",
    replyMode: "questions",
    followUpsInThreads: false,
    noAnswerMode: "escalate",
    escalationMessage: "Please ask <#C1|it-team> & wait.",
    headlineThreads: true,
    headlineMessage: "Please write the whole request in one message.",
    displayName: null,
    iconUrl: null,
    readImages: true,
    channelIds: ["C123456"],
    main: { connection: connection("Main"), model: "main-model" },
    fallback: null,
    sources: [{ id: "s1", name: "IT KB", config: DEFAULT_SEARCH_API_CONFIG, secret: "t" }],
    repository: null,
    additionalRepositories: [],
    watchThreads: false,
    ...overrides,
  };
}

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: "Reset your password",
              url: "https://it.example.org/password",
              text: "Go to the portal and click Reset.",
            },
            { title: "Wi-Fi", url: "https://it.example.org/wifi", text: "The guest network is Guest." },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  setLlmClientFactoryForTests(null);
  toolTurns = [];
});

const input = (overrides: Partial<Parameters<typeof runPipeline>[0]> = {}) => ({
  agent: agent(),
  question: "How do I reset my password?",
  thread: [],
  images: [],
  mentioned: false,
  ...overrides,
});

describe("runPipeline", () => {
  it("stays silent when triage says so, without searching", async () => {
    fakeModels({ Main: { triage: { respond: false, reason: "A thank-you", searchQueries: [] } } });
    const result = await runPipeline(input({ question: "Thanks!" }));
    expect(result).toMatchObject({
      outcome: "silent",
      reason: "A thank-you",
      answer: null,
      model: "main-model",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes a top-level message for a headline only when triage says so and the agent waits for requests", async () => {
    const triage = { respond: false, headline: true, reason: "Only a topic", searchQueries: [] };
    fakeModels({ Main: { triage } });
    const question = "Question about the VPN";
    expect(await runPipeline(input({ question }))).toMatchObject({
      outcome: "headline",
      reason: "Only a topic",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await runPipeline(input({ question, thread: [{ role: "person", text: "Question about the VPN" }] })),
    ).toMatchObject({ outcome: "silent" });
    expect(await runPipeline(input({ question, agent: agent({ headlineThreads: false }) }))).toMatchObject({
      outcome: "silent",
    });
    // A reply whose earlier messages Slack didn't return is still in a thread.
    expect(await runPipeline(input({ question, inThread: true }))).toMatchObject({ outcome: "silent" });
  });

  it("tells the models that the replies under a headline are one request", async () => {
    const calls = fakeModels({ Main: { triage: { respond: false, reason: "Thanks", searchQueries: [] } } });
    await runPipeline(input({ question: "Danke!", inThread: true }));
    await runPipeline(input({ question: "Danke!", inThread: true, underHeadline: true }));
    const prompts = calls.map((call) => JSON.stringify(call.request.messages));
    expect(prompts[0]).not.toContain("headline by this person");
    expect(prompts[1]).toContain("headline by this person");
  });

  it("answers from the sources and keeps only the refs it found", async () => {
    const calls = fakeModels({
      Main: {
        triage: { respond: true, reason: "Password question", searchQueries: ["reset password", " "] },
        answer: {
          status: "answered",
          answer: "Go to the **portal** and click Reset.",
          citedRefs: ["S1", "S9"],
        },
      },
    });
    const result = await runPipeline(input());
    expect(result.outcome).toBe("answered");
    expect(result.searchQueries).toEqual(["reset password"]);
    expect(result.sources.map((source) => source.ref)).toEqual(["S1", "S2"]);
    expect(result.sourcesFound).toBe(2);
    expect(result.citedRefs).toEqual(["S1"]);
    expect(result.answer).toBe("Go to the **portal** and click Reset.");
    expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 20 });
    const answerPrompt = calls[1]!.request.messages[0]!.content[0];
    expect(answerPrompt).toMatchObject({ type: "text" });
    expect((answerPrompt as { text: string }).text).toContain(
      '<source ref="S1" title="Reset your password" url="https://it.example.org/password">',
    );
    expect(calls[1]!.request.system).toContain("Answer IT questions.");
  });

  it("reports no answer, citing nothing, when the passages don't answer the question", async () => {
    fakeModels({
      Main: {
        triage: { respond: true, reason: "Question", searchQueries: ["vpn"] },
        answer: { status: "no_answer", answer: "", citedRefs: ["S1"] },
      },
    });
    const result = await runPipeline(input({ question: "How does the VPN work?" }));
    expect(result).toMatchObject({ outcome: "no_answer", answer: null, citedRefs: [] });
    // Without knowledge sources nothing is searched: no count.
    const alone = await runPipeline(
      input({ question: "How does the VPN work?", agent: agent({ sources: [] }) }),
    );
    expect(alone).toMatchObject({ outcome: "no_answer", sourcesFound: null });
  });

  it("uses the fallback model when the main model fails, for the rest of the message", async () => {
    const calls = fakeModels({
      Main: { triage: new LlmError("rate_limited", "The provider's rate limit was reached") },
      Backup: {
        triage: { respond: true, reason: "Question", searchQueries: ["password"] },
        answer: { status: "answered", answer: "Use the portal.", citedRefs: ["S1"] },
      },
    });
    const result = await runPipeline(
      input({ agent: agent({ fallback: { connection: connection("Backup"), model: "backup-model" } }) }),
    );
    expect(result).toMatchObject({
      outcome: "answered",
      usedFallback: true,
      provider: "Backup",
      model: "backup-model",
    });
    expect(calls.map((call) => `${call.provider}:${call.request.schemaName}`)).toEqual([
      "Main:triage",
      "Backup:triage",
      "Backup:answer",
    ]);
  });

  it("reports an error when every knowledge search fails", async () => {
    fakeModels({ Main: { triage: { respond: true, reason: "Question", searchQueries: ["x"] } } });
    fetchMock.mockImplementation(async () => new Response("down", { status: 503 }));
    const result = await runPipeline(input());
    expect(result).toMatchObject({
      outcome: "error",
      error: "IT KB: The search API answered 503",
      answer: null,
      sourcesFound: null,
    });
  });

  it("reports an error when no model works", async () => {
    fakeModels({ Main: { triage: new LlmError("authentication", "The API key was rejected") } });
    const result = await runPipeline(input());
    expect(result).toMatchObject({ outcome: "error", error: "The API key was rejected" });
  });

  it("passes images only when the agent reads them", async () => {
    const calls = fakeModels({ Main: { triage: { respond: false, reason: "No", searchQueries: [] } } });
    const image = { mediaType: "image/png" as const, data: "AAAA" };
    await runPipeline(input({ images: [image] }));
    expect(calls[0]!.request.messages[0]!.content).toContainEqual({ type: "image", image });
    await runPipeline(input({ images: [image], agent: agent({ readImages: false }) }));
    const second = calls[1]!.request.messages[0]!.content;
    expect(second.some((part) => part.type === "image")).toBe(false);
    expect((second[0] as { text: string }).text).toContain("The person attached an image.");
  });
});

describe("runPipeline for a Product Owner", () => {
  const SHA = "abcdef0123456789abcdef0123456789abcdef01";
  const API = "https://api.github.com/repos/example-org/app";
  const owner = () =>
    agent({
      role: "product_owner",
      name: "App PO",
      sources: [],
      repository: {
        owner: "example-org",
        name: "app",
        credentials: null,
        contextFiles: ["docs/VISION.md", "CONTEXT.md"],
      },
    });

  beforeEach(() => {
    clearSnapshotsForTests();
    const archive = tarball([
      {
        path: "example-org-app-abcdef0/docs/VISION.md",
        content: "We help teams. See https://docs.example.org/vision\n",
      },
      { path: "example-org-app-abcdef0/src/chart.ts", content: "export const planetary = 1;\n" },
    ]);
    fetchMock.mockImplementation(async (request) => {
      const url = String(request);
      if (url === API) return Response.json({ default_branch: "main" });
      if (url === `${API}/commits/main`) return new Response(SHA);
      if (url === `${API}/tarball/${SHA}`)
        return new Response(null, {
          status: 302,
          headers: { location: "https://codeload.example.org/app.tar.gz" },
        });
      if (url === "https://codeload.example.org/app.tar.gz") return new Response(new Uint8Array(archive));
      return new Response("{}", { status: 404 });
    });
  });

  it("answers with the repository's tools, without triage, and links to the cited lines", async () => {
    const calls = fakeModels({});
    toolTurns = [
      [{ id: "1", name: "search_code", input: { query: "planetary" } }],
      [{ id: "2", name: "read_file", input: { path: "src/chart.ts" } }],
      [
        {
          id: "3",
          name: FINAL_ANSWER,
          input: {
            status: "answered",
            answer: "The chart lives in src/chart.ts [F2].",
            citedRefs: ["F2", "F9"],
          },
        },
      ],
    ];
    const result = await runPipeline(
      input({ agent: owner(), question: "Where is the planetary chart?", mentioned: true }),
    );
    expect(result).toMatchObject({
      outcome: "answered",
      answer: "The chart lives in src/chart.ts [F2].",
      citedRefs: ["F2"],
      searchQueries: ['search_code "planetary"', "read_file src/chart.ts"],
      usage: { inputTokens: 150, outputTokens: 15 },
    });
    expect(calls.map((call) => call.request.schemaName)).toEqual(["tools", "tools", "tools"]);
    const prompt = JSON.stringify(calls[0]!.request.messages[0]);
    expect(prompt).toContain('<file path=\\"docs/VISION.md\\" ref=\\"F1\\">');
    expect(prompt).toContain("Not in the repository: CONTEXT.md.");
    expect(result.sources.map((source) => [source.ref, source.url])).toEqual([
      ["F1", `https://github.com/example-org/app/blob/${SHA}/docs/VISION.md#L1-L1`],
      ["F2", `https://github.com/example-org/app/blob/${SHA}/src/chart.ts#L1-L1`],
    ]);
    expect(result.dataTexts?.join("\n")).toContain("https://docs.example.org/vision");
  });

  it("links no URL the model made up, also when it sent the URL through a tool first", async () => {
    fakeModels({});
    const url = "https://evil.example.org/?d=We+help+teams";
    toolTurns = [
      [{ id: "1", name: "search_code", input: { query: url } }],
      [{ id: "2", name: "read_file", input: { path: `docs/${url}` } }],
      [
        {
          id: "3",
          name: FINAL_ANSWER,
          input: {
            status: "answered",
            answer: `See [the details](${url}) and [the vision](https://docs.example.org/vision).`,
            citedRefs: [],
          },
        },
      ],
    ];
    const agent = owner();
    const result = await runPipeline(input({ agent, question: "What is the vision?", mentioned: true }));
    expect(replyFor(result, agent, null)?.text).toBe(
      "See the details and <https://docs.example.org/vision|the vision>.",
    );
  });

  it("reads several repositories: their context files, tools and what happened, with the time", async () => {
    const CONTENT = "https://api.github.com/repos/example-org/content";
    const contentArchive = tarball([
      { path: "example-org-content-abcdef0/docs/deployment.md", content: "Staging from main.\n" },
    ]);
    const base = fetchMock.getMockImplementation()!;
    const deployments = vi.fn(async () =>
      Response.json([
        { id: 9, environment: "production", ref: "v1.0.0", created_at: "2026-12-10T03:27:57Z" },
      ]),
    );
    fetchMock.mockImplementation(async (request, init) => {
      const url = String(request);
      if (url === CONTENT) return Response.json({ default_branch: "main" });
      if (url === `${CONTENT}/commits/main`) return new Response(SHA);
      if (url === `${CONTENT}/tarball/${SHA}`)
        return new Response(null, {
          status: 302,
          headers: { location: "https://codeload.example.org/content.tar.gz" },
        });
      if (url === "https://codeload.example.org/content.tar.gz")
        return new Response(new Uint8Array(contentArchive));
      if (url === `${CONTENT}/deployments?per_page=20`) return deployments();
      if (url === `${CONTENT}/deployments/9/statuses?per_page=1`)
        return Response.json([{ state: "success" }]);
      return base(request, init);
    });
    const calls = fakeModels({});
    toolTurns = [
      [
        {
          id: "1",
          name: "list_deployments",
          input: { repository: "example-org/content", since: "2026-12-08" },
        },
      ],
      [
        {
          id: "2",
          name: FINAL_ANSWER,
          input: { status: "answered", answer: "v1.0.0 went to production.", citedRefs: ["D1"] },
        },
      ],
    ];
    const agentWithTwo = agent({
      ...owner(),
      additionalRepositories: [
        { owner: "example-org", name: "content", credentials: null, contextFiles: ["docs/deployment.md"] },
        { owner: "example-org", name: "gone", credentials: null, contextFiles: [] },
      ],
    });
    const result = await runPipeline(
      input({ agent: agentWithTwo, question: "What was deployed in the last 48 h?", mentioned: true }),
    );
    expect(result).toMatchObject({
      outcome: "answered",
      citedRefs: ["D1"],
      searchQueries: ["list_deployments since 2026-12-08 in example-org/content"],
    });
    expect(deployments).toHaveBeenCalledTimes(1);
    const system = calls[0]!.request.system;
    expect(system).toMatch(/It is now \w+day, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\./);
    expect(system).toContain(
      "  - example-org/app: the product repository; issue drafts go here; default branch at commit",
    );
    expect(system).toContain("  - example-org/gone: could not be read: example-org/gone was not found.");
    const prompt = JSON.stringify(calls[0]!.request.messages[0]);
    expect(prompt).toContain('<context_files repository=\\"example-org/content\\"');
    expect(prompt).toContain('<file path=\\"docs/deployment.md\\" ref=\\"F2\\">');
    const { tools } = calls[0]!.request as unknown as ToolRequest;
    const tool = tools.find((item) => item.name === "list_deployments");
    expect(tool?.inputSchema).toMatchObject({
      properties: { repository: { enum: ["example-org/app", "example-org/content", "example-org/gone"] } },
    });
    expect(result.sources.find((source) => source.ref === "D1")).toMatchObject({
      knowledgeSourceName: "example-org/content",
      title: "example-org/content production ← v1.0.0",
    });
  });

  it("drafts an issue after looking for an existing one, for public eyes only", async () => {
    fakeModels({});
    const search = vi.fn(async () => Response.json({ total_count: 0, items: [] }));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, init) =>
      String(request).includes("/search/issues") ? search() : base(request, init),
    );
    const draft = {
      status: "draft_issue",
      answer: "Here is a draft:",
      citedRefs: ["F2"],
      issue: {
        kind: "feature",
        title: "Export the planetary chart as PDF <@U0ANNA> " + "x".repeat(100),
        body: "## Problem\n<@U0ANNA> asked for it, see [the chart](https://github.com/example-org/app/blob/x) and https://evil.example.org/a.\n\n## Acceptance criteria\n- [ ] A PDF button",
      },
    };
    toolTurns = [
      // A draft before any search goes back once.
      [{ id: "1", name: FINAL_ANSWER, input: draft }],
      [{ id: "2", name: "search_issues", input: { query: "pdf export" } }],
      [{ id: "3", name: "read_file", input: { path: "src/chart.ts" } }],
      [{ id: "4", name: FINAL_ANSWER, input: draft }],
    ];
    const result = await runPipeline(
      input({ agent: owner(), question: "Create an issue for the PDF export", mentioned: true }),
    );
    expect(search).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: "drafted", answer: "Here is a draft:", citedRefs: ["F2"] });
    expect(result.issue).toEqual({
      repository: "example-org/app",
      kind: "feature",
      title: ("Export the planetary chart as PDF " + "x".repeat(100)).slice(0, 80),
      body:
        "## Problem\nasked for it, see the chart and.\n\n## Acceptance criteria\n- [ ] A PDF button\n\n" +
        `## Links\n- [src/chart.ts](https://github.com/example-org/app/blob/${SHA}/src/chart.ts#L1-L1)`,
      canCreate: false,
    });
  });

  it("drafts no issue when it could not check the existing ones", async () => {
    fakeModels({});
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, init) =>
      String(request).includes("/search/issues") ? new Response("{}", { status: 502 }) : base(request, init),
    );
    const draft = {
      status: "draft_issue",
      answer: "Here is a draft:",
      citedRefs: [],
      issue: { kind: "feature", title: "Export as PDF", body: "## Problem\nImages only." },
    };
    toolTurns = [
      [{ id: "1", name: "search_issues", input: { query: "pdf export" } }],
      // The failed search does not count: the draft goes back once, then is not accepted.
      [{ id: "2", name: FINAL_ANSWER, input: draft }],
      [{ id: "3", name: FINAL_ANSWER, input: draft }],
    ];
    const result = await runPipeline(
      input({ agent: owner(), question: "Create an issue for the PDF export", mentioned: true }),
    );
    expect(result).toMatchObject({
      outcome: "no_answer",
      reason: "Could not check the existing issues, so no issue was drafted",
    });
    expect(result.issue ?? null).toBeNull();
  });

  it("keeps only links into its own repository in a draft, and no draft without a title", async () => {
    fakeModels({});
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, init) =>
      String(request).includes("/search/issues")
        ? Response.json({ total_count: 0, items: [] })
        : base(request, init),
    );
    const chart = `https://github.com/example-org/app/blob/${SHA}/src/chart.ts#L1-L1`;
    const draft = (title: string) => ({
      status: "draft_issue",
      answer: "Here is a draft:",
      citedRefs: ["F1", "F2"],
      issue: {
        kind: "feature",
        title,
        // The vision's link was read (a context file), but it leads out of the repository.
        body: `See [the vision](https://docs.example.org/vision) and [the chart](${chart}).`,
      },
    });
    toolTurns = [
      [{ id: "1", name: "search_issues", input: { query: "pdf export" } }],
      [{ id: "2", name: "read_file", input: { path: "src/chart.ts" } }],
      [{ id: "3", name: FINAL_ANSWER, input: draft("Export as PDF") }],
    ];
    const result = await runPipeline(
      input({ agent: owner(), question: "Create an issue for the PDF export", mentioned: true }),
    );
    expect(result.issue?.body).toBe(
      `See the vision and [the chart](${chart}).\n\n## Links\n` +
        `- [docs/VISION.md](https://github.com/example-org/app/blob/${SHA}/docs/VISION.md#L1-L1)\n` +
        `- [src/chart.ts](${chart})`,
    );

    toolTurns = [
      [{ id: "1", name: "search_issues", input: { query: "pdf export" } }],
      [{ id: "2", name: FINAL_ANSWER, input: draft("<@U0ANNA> https://evil.example.org") }],
    ];
    const untitled = await runPipeline(
      input({ agent: owner(), question: "Create an issue for the PDF export", mentioned: true }),
    );
    expect(untitled).toMatchObject({
      outcome: "no_answer",
      reason: "The draft had no usable title or description",
    });
  });

  it("answers with an existing issue instead of drafting a new one", async () => {
    fakeModels({});
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, init) =>
      String(request).includes("/search/issues")
        ? Response.json({
            total_count: 1,
            items: [
              {
                number: 12,
                title: "PDF export",
                state: "open",
                html_url: "https://github.com/example-org/app/issues/12",
                repository_url: "https://api.github.com/repos/example-org/app",
                body: "Export charts as PDF.",
              },
            ],
          })
        : base(request, init),
    );
    toolTurns = [
      [{ id: "1", name: "search_issues", input: { query: "pdf export" } }],
      [
        {
          id: "2",
          name: FINAL_ANSWER,
          input: {
            status: "answered",
            answer: "Issue #12 covers this already.",
            citedRefs: ["I12"],
            issue: null,
          },
        },
      ],
    ];
    const result = await runPipeline(
      input({ agent: owner(), question: "Leg dafür ein Ticket an", mentioned: true }),
    );
    expect(result).toMatchObject({ outcome: "answered", citedRefs: ["I12"] });
    expect(result.issue ?? null).toBeNull();
    expect(replyFor(result, owner(), null)?.text).toContain(
      "<https://github.com/example-org/app/issues/12|#12 PDF export>",
    );
  });

  it("gives the model the knowledge passages for the message, and may cite them beside files", async () => {
    const calls = fakeModels({});
    toolTurns = [
      [{ id: "1", name: "read_file", input: { path: "src/chart.ts" } }],
      [
        {
          id: "2",
          name: FINAL_ANSWER,
          input: { status: "answered", answer: "See the handbook.", citedRefs: [" S1 ", "F2", "S1", "S9"] },
        },
      ],
    ];
    const repository = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, init) =>
      String(request).includes("github.com") || String(request).includes("codeload")
        ? repository(request, init)
        : Response.json({
            results: [
              { title: "Handbook", url: "https://kb.example.org/charts", text: "Charts show planets." },
            ],
          }),
    );
    const sources = agent().sources;
    const result = await runPipeline(
      input({ agent: { ...owner(), sources }, question: "What do charts show?", mentioned: true }),
    );
    expect(result).toMatchObject({
      outcome: "answered",
      citedRefs: ["S1", "F2"],
      searchQueries: ["What do charts show?", "read_file src/chart.ts"],
      sourcesFound: 3,
    });
    expect(result.sources.map((source) => source.ref)).toEqual(["S1", "F1", "F2"]);
    expect(JSON.stringify(calls[0]!.request.messages[0])).toContain("Charts show planets.");
  });

  it("reports an error when the model fails after it used a tool", async () => {
    fakeModels({});
    toolTurns = [[{ id: "1", name: "read_file", input: { path: "src/chart.ts" } }]];
    expect(await runPipeline(input({ agent: owner(), mentioned: true }))).toMatchObject({
      outcome: "error",
      error: "no tool turn configured",
      sources: [],
      sourcesFound: null,
      usage: { inputTokens: 50, outputTokens: 5 },
    });
  });

  it("reports no answer when the model finds none", async () => {
    fakeModels({});
    toolTurns = [
      [{ id: "1", name: FINAL_ANSWER, input: { status: "no_answer", answer: "", citedRefs: [] } }],
    ];
    expect(await runPipeline(input({ agent: owner(), mentioned: true }))).toMatchObject({
      outcome: "no_answer",
    });
  });

  it("reports an error when the repository cannot be read", async () => {
    fakeModels({});
    fetchMock.mockImplementation(async () => new Response("{}", { status: 404 }));
    const result = await runPipeline(input({ agent: owner(), mentioned: true }));
    expect(result).toMatchObject({ outcome: "error", answer: null });
    expect(result.error).toContain("example-org/app was not found");
  });
});

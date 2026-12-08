import { describe, expect, it, vi } from "vitest";
import type { AgentRuntime, PipelineResult } from "../agent/pipeline";
import { emptyResult } from "../agent/results";
import { runPipeline } from "../agent/pipeline";
import { runThreadCheck } from "../agent/thread-check";
import { comparable, judge, simulate } from "./agents";

vi.mock("../agent/pipeline", () => ({
  runPipeline: vi.fn(async () => ({ ...emptyResult(), outcome: "answered" })),
}));
vi.mock("../agent/thread-check", () => ({
  runThreadCheck: vi.fn(async () => ({ ...emptyResult(), outcome: "note" })),
}));

const run = (outcome: PipelineResult["outcome"], slackText: string | null) => ({
  outcome,
  reason: "Only a topic",
  error: null,
  sources: [],
  citedRefs: [],
  answer: slackText,
  slackText,
});

describe("judge", () => {
  it("passes a headline test only for a headline, and a silent test only without a post", () => {
    const headline = { expectation: "headline", expectedUrl: null };
    const silent = { expectation: "silent", expectedUrl: null };
    expect(judge(headline, run("headline", "One message, please."))).toEqual({ passed: true, failure: null });
    expect(judge(headline, run("silent", null))).toEqual({
      passed: false,
      failure: "The agent didn't take the message for a headline: Only a topic",
    });
    expect(judge(silent, run("headline", null))).toEqual({ passed: true, failure: null });
    expect(judge(silent, run("headline", "One message, please."))).toEqual({
      passed: false,
      failure: "The agent posted its headline message",
    });
  });

  it("passes a handoff test when the agent doesn't answer", () => {
    const handoff = { expectation: "handoff", expectedUrl: null };
    expect(judge(handoff, run("no_answer", "Ask the IT team in #it."))).toEqual({
      passed: true,
      failure: null,
    });
    expect(judge(handoff, run("silent", null))).toEqual({ passed: true, failure: null });
    expect(judge(handoff, run("answered", "Restart it."))).toEqual({
      passed: false,
      failure: "The agent answered",
    });
    expect(judge(handoff, run("headline", null))).toEqual({
      passed: false,
      failure: "The agent took the message for a headline and waits for the request",
    });
  });

  it("passes an expected URL cited as a section of the page", () => {
    const answer = { expectation: "answer", expectedUrl: "https://it.example.org/zoom" };
    const cited = (url: string) => ({
      ...run("answered", "Use zoom2@."),
      sources: [{ ref: "S1", knowledgeSourceName: "KB", title: "Zoom", url, section: null, text: "x" }],
      citedRefs: ["S1"],
    });
    expect(judge(answer, cited("https://it.example.org/zoom/#accounts"))).toEqual({
      passed: true,
      failure: null,
    });
    // A link in the answer's text shows the page too, cited or not.
    expect(
      judge(answer, {
        ...run("answered", "See <https://it.example.org/zoom#accounts|Zoom accounts>."),
        sources: [
          {
            ref: "S1",
            knowledgeSourceName: "KB",
            title: "Zoom",
            url: "https://it.example.org/zoom",
            section: null,
            text: "x",
          },
        ],
      }),
    ).toEqual({ passed: true, failure: null });
    expect(judge(answer, cited("https://it.example.org/zoom-rooms"))).toEqual({
      passed: false,
      failure: "The answer did not cite https://it.example.org/zoom",
    });
  });

  it("passes an answer that says the expected phrases, also without citing the page", () => {
    const answer = {
      expectation: "answer",
      expectedUrl: "https://it.example.org/zoom",
      mustSay: ["zoom2@example.org", "Passkey"],
    };
    const said = run("answered", "Sign in as *zoom2@example.org* with the account's passkey.");
    expect(judge(answer, said)).toEqual({ passed: true, failure: null });
    expect(judge(answer, run("answered", "Sign in as zoom2@example.org."))).toEqual({
      passed: false,
      failure: 'The answer did not cite https://it.example.org/zoom or say "Passkey"',
    });
    expect(judge({ ...answer, expectedUrl: null }, run("answered", "Ask the IT team."))).toEqual({
      passed: false,
      failure: 'The answer did not say "zoom2@example.org", "Passkey"',
    });
    // The cited sources' titles under the answer don't count as said.
    expect(
      judge(answer, {
        ...run(
          "answered",
          "Sign in as zoom2@example.org.\n\n:page_facing_up: <https://it.example.org/p|Passkey>",
        ),
        answer: "Sign in as zoom2@example.org.",
      }),
    ).toMatchObject({ passed: false });
    // Without phrases, the page alone decides, as before.
    expect(judge({ ...answer, mustSay: [] }, said)).toEqual({
      passed: false,
      failure: "The answer did not cite https://it.example.org/zoom",
    });
  });
});

describe("judge for a Product Owner", () => {
  it("passes a note test only for a note, and a draft test only for a draft", () => {
    const note = { expectation: "note", expectedUrl: null };
    const draft = { expectation: "draft", expectedUrl: null };
    expect(judge(note, run("note", "Export knows only PNG."))).toEqual({ passed: true, failure: null });
    expect(judge(note, run("silent", null))).toEqual({
      passed: false,
      failure: "The agent stayed silent: Only a topic",
    });
    expect(judge(draft, run("drafted", "*Feature request:* PDF"))).toEqual({ passed: true, failure: null });
    expect(judge(draft, run("answered", "Issue #12 covers it."))).toEqual({
      passed: false,
      failure: "The agent answered",
    });
  });

  it("fails silent, handoff and answer tests on a note or a draft", () => {
    expect(judge({ expectation: "silent", expectedUrl: null }, run("note", "A note"))).toEqual({
      passed: false,
      failure: "The agent posted a note",
    });
    expect(judge({ expectation: "handoff", expectedUrl: null }, run("drafted", "A draft"))).toEqual({
      passed: false,
      failure: "The agent drafted an issue",
    });
    expect(judge({ expectation: "answer", expectedUrl: null }, run("drafted", "A draft"))).toEqual({
      passed: false,
      failure: "The agent drafted an issue instead",
    });
    expect(judge({ expectation: "answer", expectedUrl: null }, run("note", "A note"))).toEqual({
      passed: false,
      failure: "The agent posted a note instead",
    });
  });
});

describe("simulate", () => {
  const owner = (overrides: Partial<AgentRuntime> = {}) =>
    ({ id: "a", role: "product_owner", watchThreads: true, ...overrides }) as AgentRuntime;
  const input = (
    agent: AgentRuntime,
    mentioned: boolean,
    thread: { role: "person" | "agent"; text: string }[] = [],
  ) => ({
    agent,
    question: "Could the chart export as PDF?",
    thread,
    images: [],
    mentioned,
  });

  it("runs a Product Owner like Slack: mentions answer, other messages go to the note check", async () => {
    expect((await simulate(input(owner(), true))).outcome).toBe("answered");
    expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
    expect((await simulate(input(owner(), false, [{ role: "person", text: "We need PDFs" }]))).outcome).toBe(
      "note",
    );
    expect(vi.mocked(runThreadCheck).mock.calls[0]![0].messages).toEqual([
      { author: "person", text: "We need PDFs" },
      { author: "person", text: "Could the chart export as PDF?" },
    ]);
    expect(await simulate(input(owner({ watchThreads: false }), false))).toMatchObject({
      outcome: "silent",
      reason: "The agent does not watch threads: it reads only mentions",
    });
    expect(await simulate(input(owner(), false, [{ role: "agent", text: "An answer" }]))).toMatchObject({
      outcome: "silent",
      reason: "The agent already spoke in this thread",
    });
    expect(vi.mocked(runThreadCheck)).toHaveBeenCalledTimes(1);
    // A support agent: the pipeline decides, mentioned or not.
    await simulate(input(owner({ role: "support", watchThreads: false }), false));
    expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(2);
  });
});

describe("comparable", () => {
  it("compares a text by its words: links as their visible text, no marks or escapes", () => {
    expect(comparable("Open <https://it.example.org/vpn|the *VPN* page> &amp; sign in\n  with `SSO`")).toBe(
      "open the vpn page & sign in with sso",
    );
    expect(
      comparable("Open [the **VPN** page](https://it.example.org/vpn) or <https://it.example.org>"),
    ).toBe("open the vpn page or https://it.example.org");
    expect(comparable("Set List<String>.")).toBe("set list<string>.");
    expect(comparable("Open <HTTPS://it.example.org/vpn|the VPN page>.")).toBe("open the vpn page.");
  });
});

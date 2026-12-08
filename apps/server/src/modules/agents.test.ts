import { describe, expect, it } from "vitest";
import type { PipelineResult } from "../agent/pipeline";
import { comparable, judge } from "./agents";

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

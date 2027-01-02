import { describe, expect, it } from "vitest";
import {
  cleanIssueText,
  draftIssueBody,
  draftMessage,
  failureReason,
  ISSUE_ACTIONS,
  issueFooter,
  MAX_DRAFT_BODY,
  removeContacts,
  type DraftView,
} from "./issue-drafts";

const ID = "00000000-0000-4000-8000-00000000d001";
const FILE = "https://github.com/example-org/app/blob/abc/src/export.ts#L1-L3";

const draft = (overrides: Partial<DraftView> = {}): DraftView => ({
  id: ID,
  repository: "example-org/app",
  kind: "feature",
  title: "Export charts as PDF",
  body: "## Problem\nReports are shared as images.\n\n## Acceptance criteria\n- [ ] A PDF button",
  status: "open",
  canCreate: true,
  ...overrides,
});

describe("cleanIssueText", () => {
  it("removes Slack mentions and links to anything the model did not read", () => {
    const text =
      "<@U0ANNA> wants it, says <@U0BEN|ben>. <!here> See [code](https://github.com/x/y) and " +
      `[file](${FILE}) in <#C0123|product>. More at https://evil.example.org/x.`;
    expect(cleanIssueText(text, new Set([FILE]))).toBe(
      `wants it, says. See code and [file](${FILE}) in #product. More at.`,
    );
  });
});

describe("removeContacts", () => {
  it("removes email addresses and phone numbers, not dates, versions, numbers or links", () => {
    expect(
      removeContacts(
        "Write to anna.berg+crew@example.org or call +49 30 1234567, 0171 1234567 or (030) 123 456 78.",
      ),
    ).toBe("Write to [removed] or call [removed], [removed] or [removed].");
    const kept =
      "Since 2026-12-08 (08.12.2026, 08/12/2026), version 1.10.0 and v0.12.1 break #1234 and PR 5678; " +
      "1,000,000 rows at 10:00, ts 1700000000.000100, commit 0123456789abcdef, " +
      `[file](${FILE}), https://github.com/example-org/app/issues/0123456789 and npm i react@18.3.1.`;
    expect(removeContacts(kept)).toBe(kept);
  });
});

describe("draftIssueBody", () => {
  it("cuts the body to what Slack can show, and is empty without text", () => {
    const body = draftIssueBody(
      `## Problem\n${"A long line of text.\n".repeat(1000)}`,
      [{ title: "src/export.ts", url: FILE }],
      new Set(),
    );
    expect(body.length).toBeLessThanOrEqual(MAX_DRAFT_BODY);
    expect(body).toMatch(/text\.\n…\n\n## Links\n- \[src\/export\.ts\]/);
    expect(draftIssueBody("<@U0ANNA> https://evil.example.org", [{ title: "x", url: FILE }], new Set())).toBe(
      "",
    );
  });

  it("adds the links of the cited refs", () => {
    expect(
      draftIssueBody(
        "Text",
        [
          { title: "src/export.ts", url: FILE },
          { title: "No link", url: null },
        ],
        new Set(),
      ),
    ).toBe(`Text\n\n## Links\n- [src/export.ts](${FILE})`);
  });
});

describe("issueFooter", () => {
  it("links the Slack conversation when the workspace URL is known", () => {
    expect(issueFooter("https://example.slack.com/archives/C1/p1")).toBe(
      "---\nDrafted by Crew from a Slack conversation: https://example.slack.com/archives/C1/p1",
    );
    expect(issueFooter(null)).toBe("---\nDrafted by Crew from a Slack conversation.");
  });
});

describe("draftMessage", () => {
  it("never splits an emoji between two sections", () => {
    const message = draftMessage(draft({ body: "a" + "😀".repeat(2000) }));
    const texts = message.blocks
      .filter((block) => block.type === "section")
      .map((block) => (block as { text: { text: string } }).text.text);
    expect(texts.length).toBeGreaterThan(2);
    for (const text of texts) expect(text.isWellFormed()).toBe(true);
  });

  it("shows an open draft with Create and Cancel", () => {
    const message = draftMessage(draft({ intro: "Here is a draft:" }));
    expect(message.text).toBe("Issue draft (feature request): Export charts as PDF");
    expect(message.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "Here is a draft:", verbatim: true } },
      {
        type: "section",
        text: { type: "mrkdwn", text: "*Feature request:* Export charts as PDF", verbatim: true },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "*Problem*\nReports are shared as images.\n\n*Acceptance criteria*\n• ☐ A PDF button",
          verbatim: true,
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: "Anyone here can create it. It will be public in <https://github.com/example-org/app|example-org/app>.",
            verbatim: true,
          },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Create issue" },
            action_id: ISSUE_ACTIONS.create,
            value: ID,
            style: "primary",
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Cancel" },
            action_id: ISSUE_ACTIONS.cancel,
            value: ID,
          },
        ],
      },
    ]);
  });

  it("escapes the title in the notification text, where Slack reads markup too", () => {
    // What is left of a broadcast nested in another one.
    const title = cleanIssueText("<!chan<!here>nel> Fix the export", new Set());
    for (const status of ["open", "failed"] as const) {
      const { text, blocks } = draftMessage(draft({ title, status }));
      expect(text).toContain("&lt;!channel&gt; Fix the export");
      expect(JSON.stringify(blocks)).not.toContain("<!");
    }
  });

  it("shows no buttons without the GitHub App", () => {
    const message = draftMessage(draft({ canCreate: false }));
    expect(message.blocks.some((block) => block.type === "actions")).toBe(false);
    expect(JSON.stringify(message.blocks)).toContain("Creating issues needs the GitHub connection");
  });

  it("shows the whole body in sections that fit Slack, and cuts a long intro", () => {
    const body = Array.from({ length: 400 }, (_, index) => `Line ${index} of the body text.`).join("\n");
    const blocks = draftMessage(draft({ body, intro: "x".repeat(4000) })).blocks;
    const texts = blocks.flatMap((block) =>
      block.type === "section" ? [(block as { text: { text: string } }).text.text] : [],
    );
    expect(texts.every((text) => text.length <= 3000)).toBe(true);
    expect(texts[0]).toMatch(/^x+…$/);
    expect(texts.slice(2)).toHaveLength(4);
    expect(texts.slice(2).join("\n")).toBe(body);
  });

  it("shows a failure with Try again, and the end states without buttons", () => {
    const failed = draftMessage(draft({ status: "failed", errorCode: "timeout" }));
    expect(JSON.stringify(failed.blocks)).toContain("Check <https://github.com/example-org/app/issues|");
    expect(JSON.stringify(failed.blocks)).toContain(ISSUE_ACTIONS.retry);

    expect(
      draftMessage(
        draft({
          status: "created",
          issueNumber: 7,
          issueUrl: "https://github.com/example-org/app/issues/7",
          actedBy: "U0ANNA",
        }),
      ).blocks,
    ).toEqual([
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":white_check_mark: Created <https://github.com/example-org/app/issues/7|#7 Export charts as PDF> by <@U0ANNA>",
          verbatim: true,
        },
      },
    ]);
    expect(JSON.stringify(draftMessage(draft({ status: "cancelled", actedBy: "U0BEN" })).blocks)).toContain(
      "Cancelled by <@U0BEN>: ~Export charts as PDF~",
    );
    expect(JSON.stringify(draftMessage(draft({ title: null, body: null })).blocks)).toContain("expired");
  });

  it("asks to check the issues before trying again when the issue may exist", () => {
    for (const code of ["timeout", "unavailable", "unknown", "interrupted"]) {
      expect(failureReason(code, "example-org/app")).toBe(
        "GitHub did not confirm the issue. Check <https://github.com/example-org/app/issues|the issues of example-org/app> before you try again: it may exist already.",
      );
    }
  });

  it("names what an admin can do about permission problems", () => {
    expect(failureReason("authentication", "example-org/app")).toContain('"Issues: Read and write"');
    expect(failureReason("not_installed", "example-org/app")).toContain("not installed on example-org/app");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { DEFAULT_APP_SETTINGS } from "@crew/shared/api/settings";
import { getDb } from "../db/client";
import { agentChannels, agents, exchanges, issueDrafts } from "../db/schema";
import { resetDatabase } from "../test/helpers";
import type { AgentRuntime, PipelineResult } from "../agent/pipeline";
import { ISSUE_ACTIONS } from "../agent/issue-drafts";
import { GithubError } from "../github/client";
import type { BotConfig } from "./config-store";
import { handleMessage, type MessageEvent } from "./handler";
import {
  failInterruptedDrafts,
  handleInteraction,
  type BlockActions,
  type InteractionDeps,
} from "./interactions";
import { runMaintenance } from "./maintenance";
import type { SlackPort } from "./slack-port";

const AGENT_ID = "00000000-0000-4000-8000-0000000000c1";
const BOT = "UBOT";
const CHANNEL = "C0PRODUCT";
const THREAD = "1700000000.000100";
const MESSAGE = "1700000001.000200";
const CREDENTIALS = { appId: "1", privateKey: "test-key" };

function agent(): AgentRuntime {
  return {
    id: AGENT_ID,
    name: "App PO",
    enabled: true,
    role: "product_owner",
    instructions: "",
    replyMode: "questions",
    followUpsInThreads: false,
    noAnswerMode: "silent",
    escalationMessage: "",
    headlineThreads: false,
    headlineMessage: "",
    displayName: "Product Owner",
    iconUrl: null,
    readImages: false,
    channelIds: [CHANNEL],
    main: null,
    fallback: null,
    sources: [],
    repository: { owner: "example-org", name: "app", credentials: CREDENTIALS, contextFiles: [] },
    additionalRepositories: [],
    watchThreads: false,
  };
}

function botConfig(retentionDays = DEFAULT_APP_SETTINGS.retentionDays): BotConfig {
  return {
    slack: {
      botToken: "xoxb",
      appToken: "xapp",
      botUserId: BOT,
      teamUrl: "https://example.slack.com/",
      alertChannelId: null,
      fingerprint: "f",
    },
    settings: { ...DEFAULT_APP_SETTINGS, retentionDays },
    agentsByChannel: new Map([[CHANNEL, agent()]]),
  };
}

function fakeSlack() {
  const posted: Parameters<SlackPort["postMessage"]>[0][] = [];
  const updated: Parameters<SlackPort["updateMessage"]>[0][] = [];
  const port: SlackPort = {
    postMessage: vi.fn(async (message) => {
      posted.push(message);
      return MESSAGE;
    }),
    updateMessage: vi.fn(async (message) => {
      updated.push(message);
    }),
    addReaction: vi.fn(async () => undefined),
    removeReaction: vi.fn(async () => undefined),
    threadHistory: vi.fn(async () => []),
    threadAuthors: vi.fn(async () => []),
    findMessage: vi.fn(async () => null),
    threadMessages: vi.fn(async () => null),
    downloadImage: vi.fn(async () => null),
  };
  return { port, posted, updated };
}

async function insertDraft(values: Partial<typeof issueDrafts.$inferInsert> = {}) {
  const [row] = await getDb()
    .insert(issueDrafts)
    .values({
      agentId: AGENT_ID,
      channelId: CHANNEL,
      threadTs: THREAD,
      messageTs: MESSAGE,
      repository: "example-org/app",
      requestedBy: "U0ANNA",
      kind: "bug",
      title: "Fix the PDF export",
      body: "## Steps to reproduce\n1. Export",
      ...values,
    })
    .returning();
  return row!;
}

const click = (
  draftId: string,
  action: string = ISSUE_ACTIONS.create,
  overrides: Partial<BlockActions> = {},
): BlockActions => ({
  type: "block_actions",
  user: { id: "U0BEN" },
  channel: { id: CHANNEL },
  container: { channel_id: CHANNEL, message_ts: MESSAGE },
  actions: [{ action_id: action, value: draftId }],
  ...overrides,
});

function deps(retentionDays?: number) {
  const slack = fakeSlack();
  const createIssue = vi.fn<NonNullable<InteractionDeps["createIssue"]>>(async () => ({
    number: 7,
    url: "https://github.com/example-org/app/issues/7",
  }));
  const value: InteractionDeps = {
    db: getDb(),
    slack: slack.port,
    config: () => botConfig(retentionDays),
    credentials: async () => CREDENTIALS,
    createIssue,
  };
  return { slack, createIssue, deps: value };
}

const draftRow = async (id: string) =>
  (await getDb().select().from(issueDrafts).where(eq(issueDrafts.id, id)))[0]!;

beforeEach(async () => {
  await resetDatabase();
  await getDb().insert(agents).values({
    id: AGENT_ID,
    name: "App PO",
    role: "product_owner",
    enabled: true,
    githubRepository: "example-org/app",
  });
  await getDb().insert(agentChannels).values({ channelId: CHANNEL, agentId: AGENT_ID });
});

afterEach(() => vi.unstubAllGlobals());

describe("a draft from a mention", () => {
  it("stores the draft and the outcome before posting it with its buttons", async () => {
    const slack = fakeSlack();
    const result: PipelineResult = {
      outcome: "drafted",
      reason: null,
      searchQueries: ['search_issues "pdf"'],
      sources: [],
      sourcesFound: 0,
      citedRefs: [],
      answer: "Here is a draft:",
      issue: {
        repository: "example-org/app",
        kind: "feature",
        title: "Export charts as PDF",
        body: "## Problem\nImages only.",
        canCreate: true,
      },
      provider: "Main",
      model: "m",
      usedFallback: false,
      error: null,
      timings: { triageMs: null, searchMs: 1, answerMs: 1, totalMs: 2 },
      usage: { inputTokens: 10, outputTokens: 1 },
    };
    vi.mocked(slack.port.postMessage).mockImplementationOnce(async (message) => {
      const [draft] = await getDb().select().from(issueDrafts);
      expect(draft).toMatchObject({
        status: "open",
        messageTs: null,
        requestedBy: "U0ANNA",
        threadTs: THREAD,
      });
      const [exchange] = await getDb().select().from(exchanges);
      expect(exchange).toMatchObject({ outcome: "drafted", answerTs: null });
      slack.posted.push(message);
      return MESSAGE;
    });
    const event: MessageEvent = {
      type: "message",
      channel: CHANNEL,
      user: "U0ANNA",
      text: `<@${BOT}> create an issue for the PDF export`,
      ts: (Date.now() / 1000).toFixed(6),
      thread_ts: THREAD,
    };
    await handleMessage(
      { db: getDb(), slack: slack.port, config: () => botConfig(), runPipeline: async () => result },
      event,
    );
    const [draft] = await getDb().select().from(issueDrafts);
    expect(draft).toMatchObject({
      agentId: AGENT_ID,
      repository: "example-org/app",
      kind: "feature",
      title: "Export charts as PDF",
      status: "open",
      messageTs: MESSAGE,
    });
    expect(slack.posted).toHaveLength(1);
    expect(slack.posted[0]).toMatchObject({
      channel: CHANNEL,
      threadTs: THREAD,
      text: "Issue draft (feature request): Export charts as PDF",
      username: "Product Owner",
    });
    expect(JSON.stringify(slack.posted[0]!.blocks)).toContain(`"value":"${draft!.id}"`);
    const [exchange] = await getDb().select().from(exchanges);
    expect(exchange).toMatchObject({ outcome: "drafted", answerTs: MESSAGE, answer: "Here is a draft:" });
  });
});

describe("handleInteraction", () => {
  const setAgent = (values: Partial<typeof agents.$inferInsert>) =>
    getDb().update(agents).set(values).where(eq(agents.id, AGENT_ID));

  it("creates the issue in a repository that was renamed on GitHub and in the agent's settings", async () => {
    const names: Record<string, string> = { "example-org/app": "example-org/new-app" };
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const name = String(url).replace("https://api.github.com/repos/", "");
      return names[name] ? Response.json({ full_name: names[name] }) : new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { createIssue, deps: d } = deps();
    d.credentials = async () => null;
    await setAgent({ githubRepository: "example-org/new-app" });

    const draft = await insertDraft();
    await handleInteraction(d, click(draft.id));
    expect(createIssue).toHaveBeenCalledWith(null, "example-org/new-app", expect.anything());
    expect(await draftRow(draft.id)).toMatchObject({
      status: "created",
      repository: "example-org/new-app",
    });

    // GitHub does not answer: the reason is GitHub's, and it can be tried again.
    fetchMock.mockResolvedValueOnce(new Response("busy", { status: 503 }));
    const unanswered = await insertDraft();
    await handleInteraction(d, click(unanswered.id));
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(await draftRow(unanswered.id)).toMatchObject({ status: "failed", errorCode: "unavailable" });

    // Another repository of that name by now.
    names["example-org/app"] = "example-org/app";
    const other = await insertDraft();
    await handleInteraction(d, click(other.id));
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(await draftRow(other.id)).toMatchObject({ status: "failed", errorCode: "agent_changed" });
  });

  // The bot's configuration still has the agent as it was: the database decides.
  it.each<[string, () => Promise<unknown>]>([
    ["is disabled", () => setAgent({ enabled: false })],
    ["has left the channel", () => getDb().delete(agentChannels)],
    ["was deleted", () => getDb().delete(agents)],
    [
      "was replaced in the channel by another for the same repository",
      async () => {
        const [other] = await getDb()
          .insert(agents)
          .values({
            name: "Other PO",
            role: "product_owner",
            enabled: true,
            githubRepository: "example-org/app",
          })
          .returning();
        await getDb().update(agentChannels).set({ agentId: other!.id });
      },
    ],
    ["has another product repository", () => setAgent({ githubRepository: "example-org/another-app" })],
  ])("creates nothing once the draft's agent %s", async (_case, change) => {
    vi.stubGlobal("fetch", async () => Response.json({ full_name: "example-org/app" }));
    const draft = await insertDraft();
    const { slack, createIssue, deps: d } = deps();
    d.credentials = async () => null;
    await change();
    await handleInteraction(d, click(draft.id));
    expect(createIssue).not.toHaveBeenCalled();
    expect(await draftRow(draft.id)).toMatchObject({ status: "failed", errorCode: "agent_changed" });
    expect(JSON.stringify(slack.updated.at(-1)!.blocks)).toContain("no longer works for example-org/app");
  });

  it("creates the issue by Try again once the agent is set up again", async () => {
    const draft = await insertDraft();
    const { createIssue, deps: d } = deps();
    await setAgent({ enabled: false });
    await handleInteraction(d, click(draft.id));
    await setAgent({ enabled: true });
    await handleInteraction(d, click(draft.id, ISSUE_ACTIONS.retry));
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(await draftRow(draft.id)).toMatchObject({ status: "created" });
  });

  it("creates the issue once, with the footer, even when clicked twice", async () => {
    const draft = await insertDraft();
    const { slack, createIssue, deps: d } = deps();
    await Promise.all([handleInteraction(d, click(draft.id)), handleInteraction(d, click(draft.id))]);
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(createIssue).toHaveBeenCalledWith(CREDENTIALS, "example-org/app", {
      kind: "bug",
      title: "Fix the PDF export",
      body:
        "## Steps to reproduce\n1. Export\n\n---\nDrafted by Crew from a Slack conversation: " +
        `https://example.slack.com/archives/${CHANNEL}/p1700000000000100`,
    });
    expect(await draftRow(draft.id)).toMatchObject({
      status: "created",
      issueNumber: 7,
      issueUrl: "https://github.com/example-org/app/issues/7",
      actedBy: "U0BEN",
      title: "Fix the PDF export",
    });
    expect(slack.updated.at(-1)).toMatchObject({ channel: CHANNEL, ts: MESSAGE });
    expect(JSON.stringify(slack.updated.at(-1)!.blocks)).toContain(
      "Created <https://github.com/example-org/app/issues/7|#7 Fix the PDF export> by <@U0BEN>",
    );
    // A later click on the created draft does nothing.
    await handleInteraction(d, click(draft.id, ISSUE_ACTIONS.retry));
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("cancels an open draft, and a cancelled draft is not created", async () => {
    const draft = await insertDraft();
    const { slack, createIssue, deps: d } = deps();
    await handleInteraction(d, click(draft.id, ISSUE_ACTIONS.cancel));
    expect(await draftRow(draft.id)).toMatchObject({ status: "cancelled", actedBy: "U0BEN" });
    expect(JSON.stringify(slack.updated.at(-1)!.blocks)).toContain("Cancelled by <@U0BEN>");
    await handleInteraction(d, click(draft.id));
    expect(createIssue).not.toHaveBeenCalled();
  });

  it("stores a failure with its code, offers Try again, and creates on retry", async () => {
    const draft = await insertDraft();
    const { slack, createIssue, deps: d } = deps();
    createIssue.mockRejectedValueOnce(new GithubError("authentication", "The GitHub App lacks a permission"));
    await handleInteraction(d, click(draft.id));
    expect(await draftRow(draft.id)).toMatchObject({ status: "failed", errorCode: "authentication" });
    const failed = JSON.stringify(slack.updated.at(-1)!.blocks);
    expect(failed).toContain("Issues: Read and write");
    expect(failed).toContain(ISSUE_ACTIONS.retry);
    // Create on a failed draft does nothing; Try again does.
    await handleInteraction(d, click(draft.id));
    expect(createIssue).toHaveBeenCalledTimes(1);
    await handleInteraction(d, click(draft.id, ISSUE_ACTIONS.retry));
    expect(createIssue).toHaveBeenCalledTimes(2);
    expect(await draftRow(draft.id)).toMatchObject({ status: "created", errorCode: null });
  });

  it("ignores clicks from another channel or message, and unknown actions", async () => {
    const draft = await insertDraft();
    const { createIssue, deps: d } = deps();
    await handleInteraction(d, click(draft.id, ISSUE_ACTIONS.create, { channel: { id: "C0OTHER" } }));
    await handleInteraction(
      d,
      click(draft.id, ISSUE_ACTIONS.create, {
        container: { channel_id: CHANNEL, message_ts: "1700000009.000000" },
      }),
    );
    await handleInteraction(d, click(draft.id, "something_else"));
    await handleInteraction(d, click("not-a-uuid"));
    expect(createIssue).not.toHaveBeenCalled();
    expect((await draftRow(draft.id)).status).toBe("open");
  });

  it("clears the texts at once without retention, and says when a draft expired", async () => {
    const draft = await insertDraft();
    const { slack, deps: d } = deps(0);
    await handleInteraction(d, click(draft.id));
    expect(await draftRow(draft.id)).toMatchObject({ status: "created", title: null, body: null });
    expect(JSON.stringify(slack.updated.at(-1)!.blocks)).toContain("#7 Fix the PDF export");

    const expired = await insertDraft({ title: null, body: null, textRemovedAt: new Date() });
    const other = deps();
    await handleInteraction(other.deps, click(expired.id));
    expect(other.createIssue).not.toHaveBeenCalled();
    expect(JSON.stringify(other.slack.updated.at(-1)!.blocks)).toContain("This draft expired");
  });

  it("marks drafts creating for over five minutes as failed, without creating them", async () => {
    const stale = await insertDraft({ status: "creating", updatedAt: new Date(Date.now() - 6 * 60_000) });
    // A click another bot process may still be completing stays.
    const recent = await insertDraft({ status: "creating", updatedAt: new Date(Date.now() - 60_000) });
    const { slack } = deps();
    expect(await failInterruptedDrafts(getDb(), slack.port)).toBe(1);
    expect(await draftRow(stale.id)).toMatchObject({ status: "failed", errorCode: "interrupted" });
    expect((await draftRow(recent.id)).status).toBe("creating");
    const text = JSON.stringify(slack.updated.at(-1)!.blocks);
    expect(text).toContain("before you try again");
    expect(text).toContain(ISSUE_ACTIONS.retry);
  });

  it("stores no outcome for an attempt that was given up meanwhile", async () => {
    const draft = await insertDraft();
    const { slack, createIssue, deps: d } = deps();
    const giveUp = () =>
      getDb()
        .update(issueDrafts)
        .set({ status: "failed", errorCode: "interrupted", updatedAt: sql`now()` })
        .where(eq(issueDrafts.id, draft.id));
    createIssue.mockImplementationOnce(async () => {
      await giveUp();
      return { number: 7, url: "https://github.com/example-org/app/issues/7" };
    });
    await handleInteraction(d, click(draft.id));
    expect(await draftRow(draft.id)).toMatchObject({ status: "failed", errorCode: "interrupted" });
    expect(slack.updated).toHaveLength(1); // only "Creating…"

    // Neither does a failure: a newer attempt (Try again) keeps its state.
    createIssue.mockImplementationOnce(async () => {
      await getDb()
        .update(issueDrafts)
        .set({ status: "creating", updatedAt: sql`now() + interval '1 second'` })
        .where(eq(issueDrafts.id, draft.id));
      throw new GithubError("timeout", "GitHub did not answer in time");
    });
    await handleInteraction(d, click(draft.id, ISSUE_ACTIONS.retry));
    expect(await draftRow(draft.id)).toMatchObject({ status: "creating", errorCode: null });
  });

  it("binds a draft whose message ts was not stored to the clicked message", async () => {
    const draft = await insertDraft({ messageTs: null });
    const { slack, createIssue, deps: d } = deps();
    await handleInteraction(d, click(draft.id));
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(await draftRow(draft.id)).toMatchObject({ status: "created", messageTs: MESSAGE });
    expect(slack.updated.map((message) => message.ts)).toEqual([MESSAGE, MESSAGE]);
  });
});

describe("a click while the draft is being posted", () => {
  it("still records the issue it creates", async () => {
    const { slack, createIssue, deps: d } = deps();
    let finishIssue!: () => void;
    createIssue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishIssue = () => resolve({ number: 8, url: "https://github.com/example-org/app/issues/8" });
        }),
    );
    let clicking: Promise<void> | undefined;
    vi.mocked(slack.port.postMessage).mockImplementationOnce(async () => {
      const [draft] = await getDb().select().from(issueDrafts);
      clicking = handleInteraction(d, click(draft!.id));
      await vi.waitFor(() => expect(createIssue).toHaveBeenCalled());
      return MESSAGE;
    });
    const result: PipelineResult = {
      outcome: "drafted",
      reason: null,
      searchQueries: [],
      sources: [],
      sourcesFound: 0,
      citedRefs: [],
      answer: null,
      issue: {
        repository: "example-org/app",
        kind: "bug",
        title: "Fix the PDF export",
        body: "## Steps to reproduce\n1. Export",
        canCreate: true,
      },
      provider: "Main",
      model: "m",
      usedFallback: false,
      error: null,
      timings: { triageMs: null, searchMs: 1, answerMs: 1, totalMs: 2 },
      usage: { inputTokens: 10, outputTokens: 1 },
    };
    await handleMessage(
      { db: getDb(), slack: slack.port, config: () => botConfig(), runPipeline: async () => result },
      {
        type: "message",
        channel: CHANNEL,
        user: "U0ANNA",
        text: `<@${BOT}> create an issue`,
        ts: (Date.now() / 1000).toFixed(6),
        thread_ts: THREAD,
      },
    );
    finishIssue();
    await clicking;
    const [draft] = await getDb().select().from(issueDrafts);
    expect(draft).toMatchObject({ status: "created", issueNumber: 8, messageTs: MESSAGE });
    expect(createIssue).toHaveBeenCalledTimes(1);
  });
});

describe("maintenance", () => {
  it("removes draft texts after the retention period", async () => {
    const old = await insertDraft();
    const fresh = await insertDraft();
    await getDb()
      .update(issueDrafts)
      .set({ createdAt: sql`now() - interval '100 days'` })
      .where(eq(issueDrafts.id, old.id));
    await runMaintenance(getDb());
    expect(await draftRow(old.id)).toMatchObject({ title: null, body: null });
    expect((await draftRow(old.id)).textRemovedAt).not.toBeNull();
    expect(await draftRow(fresh.id)).toMatchObject({ title: "Fix the PDF export" });
  });
});

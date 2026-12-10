import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { DEFAULT_APP_SETTINGS } from "@crew/shared/api/settings";
import { getDb } from "../db/client";
import { agents, exchanges, threadWatches } from "../db/schema";
import { resetDatabase } from "../test/helpers";
import type { AgentRuntime, PipelineResult } from "../agent/pipeline";
import type { ThreadCheckInput } from "../agent/thread-check";
import type { BotConfig } from "./config-store";
import { handleMessage, type MessageEvent } from "./handler";
import { runMaintenance } from "./maintenance";
import type { SlackPort, SlackThreadMessage } from "./slack-port";
import {
  CLAIM_TIMEOUT_MS,
  checkThread,
  claimDueThreads,
  compareTs,
  QUIET_MS,
  recordThreadActivity,
  releaseClaim,
  type ClaimedWatch,
  type WatchDeps,
} from "./thread-watch";

const AGENT_ID = "00000000-0000-4000-8000-0000000000b1";
const OTHER_ID = "00000000-0000-4000-8000-0000000000b2";
const BOT = "UBOT";
const CHANNEL = "C0PRODUCT";

function agent(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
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
    repository: { owner: "example-org", name: "app", credentials: null, contextFiles: [] },
    additionalRepositories: [],
    watchThreads: true,
    ...overrides,
  };
}

function botConfig(runtime: AgentRuntime, retentionDays = DEFAULT_APP_SETTINGS.retentionDays): BotConfig {
  return {
    slack: {
      botToken: "xoxb",
      appToken: "xapp",
      botUserId: BOT,
      teamUrl: null,
      alertChannelId: null,
      fingerprint: "f",
    },
    settings: { ...DEFAULT_APP_SETTINGS, retentionDays },
    agentsByChannel: new Map(runtime.channelIds.map((id) => [id, runtime])),
  };
}

const FILE_URL = "https://github.com/example-org/app/blob/abc/src/export.ts#L1-L3";

function checkResult(overrides: Partial<PipelineResult> = {}): PipelineResult {
  return {
    outcome: "note",
    reason: "A concrete feature request",
    searchQueries: ["read_file src/export.ts"],
    sources: [
      {
        ref: "F1",
        knowledgeSourceName: "example-org/app",
        title: "src/export.ts",
        url: FILE_URL,
        section: null,
        text: "export const formats = ['png'];",
      },
    ],
    sourcesFound: 1,
    citedRefs: ["F1"],
    answer: "Export knows only PNG today.",
    provider: "Main",
    model: "m",
    usedFallback: false,
    error: null,
    timings: { triageMs: 1, searchMs: 0, answerMs: 1, totalMs: 2 },
    usage: { inputTokens: 80, outputTokens: 8 },
    ...overrides,
  };
}

/** A Slack ts `minutesAgo` minutes in the past. */
const tsAgo = (minutesAgo: number, micro = 100) =>
  `${Math.floor(Date.now() / 1000 - minutesAgo * 60)}.${String(micro).padStart(6, "0")}`;

function fakeSlack(thread: SlackThreadMessage[] | null | Error = []) {
  const posted: Parameters<SlackPort["postMessage"]>[0][] = [];
  const port: SlackPort = {
    postMessage: vi.fn(async (message) => {
      posted.push(message);
      return `1800000000.00010${posted.length}`;
    }),
    updateMessage: vi.fn(async () => undefined),
    addReaction: vi.fn(async () => undefined),
    removeReaction: vi.fn(async () => undefined),
    threadHistory: vi.fn(async () => []),
    threadAuthors: vi.fn(async () => []),
    findMessage: vi.fn(async () => null),
    threadMessages: vi.fn(async () => {
      if (thread instanceof Error) throw thread;
      return thread;
    }),
    downloadImage: vi.fn(async () => null),
  };
  return { port, posted };
}

let unique = 0;

async function insertWatch(
  values: Partial<typeof threadWatches.$inferInsert> & { minutesQuiet?: number } = {},
): Promise<Omit<ClaimedWatch, "claimedAt">> {
  const { minutesQuiet = 11, ...rest } = values;
  unique += 1;
  const lastMessageTs = rest.lastMessageTs ?? tsAgo(minutesQuiet, 1000 + unique);
  const [row] = await getDb()
    .insert(threadWatches)
    .values({
      agentId: AGENT_ID,
      channelId: CHANNEL,
      threadTs: rest.threadTs ?? tsAgo(minutesQuiet + 5, 1000 + unique),
      lastMessageTs,
      lastActivityAt: new Date(Number(lastMessageTs) * 1000),
      ...rest,
    })
    .returning();
  return {
    id: row!.id,
    agentId: row!.agentId,
    channelId: row!.channelId,
    threadTs: row!.threadTs,
    lastMessageTs: row!.lastMessageTs,
  };
}

const watchRows = () => getDb().select().from(threadWatches);

beforeEach(async () => {
  await resetDatabase();
  await getDb()
    .insert(agents)
    .values([
      { id: AGENT_ID, name: "App PO", role: "product_owner" },
      { id: OTHER_ID, name: "Other PO", role: "product_owner" },
    ]);
});

describe("recording thread activity", () => {
  const event = (overrides: Partial<MessageEvent> = {}): MessageEvent => ({
    type: "message",
    channel: CHANNEL,
    user: "UPERSON",
    text: "Could the chart export as PDF?",
    ts: tsAgo(1),
    ...overrides,
  });
  const handle = (runtime: AgentRuntime, message: MessageEvent) =>
    handleMessage(
      { db: getDb(), slack: fakeSlack().port, config: () => botConfig(runtime), runPipeline: vi.fn() },
      message,
    );

  it("marks the thread of every person's message, keeping the newest message", async () => {
    const root = tsAgo(5, 1);
    await handle(agent(), event({ ts: root }));
    const later = tsAgo(1, 2);
    await handle(agent(), event({ ts: later, thread_ts: root, user: "UOTHER" }));
    // Out of order: an older reply arrives last.
    await handle(agent(), event({ ts: tsAgo(3, 3), thread_ts: root }));
    const rows = await watchRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agentId: AGENT_ID,
      channelId: CHANNEL,
      threadTs: root,
      lastMessageTs: later,
      checkedTs: null,
      notedAt: null,
    });
    expect(rows[0]!.lastActivityAt.getTime()).toBe(Number(later.split(".")[0]) * 1000);
    // No texts are stored, and no exchange for messages the agent does not answer.
    expect(JSON.stringify(rows)).not.toContain("PDF");
    expect(await getDb().select().from(exchanges)).toHaveLength(0);
  });

  it("ignores bots, edits, the bot's own, old messages and agents that do not watch", async () => {
    await handle(agent(), event({ bot_id: "B1" }));
    await handle(agent(), event({ subtype: "message_changed" }));
    await handle(agent(), event({ user: BOT }));
    await handle(agent(), event({ ts: tsAgo(20) }));
    await handle(agent({ watchThreads: false }), event());
    expect(await watchRows()).toHaveLength(0);
    await handle(agent(), event({ subtype: "thread_broadcast" }));
    expect(await watchRows()).toHaveLength(1);
  });
});

describe("claimDueThreads", () => {
  it("claims only quiet, unchecked, recent threads the agent has not spoken in", async () => {
    const due = await insertWatch();
    await insertWatch({ minutesQuiet: 5 }); // not quiet yet
    await insertWatch({ minutesQuiet: 8 * 24 * 60 }); // too old
    await insertWatch({ notedAt: new Date() });
    const checked = tsAgo(12, 7);
    await insertWatch({ lastMessageTs: checked, checkedTs: checked });
    const answered = await insertWatch();
    await getDb()
      .insert(exchanges)
      .values({
        agentId: AGENT_ID,
        channelId: CHANNEL,
        messageTs: tsAgo(30, 9),
        threadTs: answered.threadTs,
        outcome: "silent",
        answerTs: tsAgo(29, 9),
      });
    const pending = await insertWatch();
    await getDb()
      .insert(exchanges)
      .values({ agentId: AGENT_ID, channelId: CHANNEL, messageTs: pending.threadTs, outcome: "pending" });
    // A check that stayed silent before does not count as speaking.
    const silent = await insertWatch({ checkedTs: tsAgo(40, 5) });
    await getDb()
      .insert(exchanges)
      .values({
        agentId: AGENT_ID,
        channelId: CHANNEL,
        messageTs: tsAgo(40, 5),
        threadTs: silent.threadTs,
        outcome: "silent",
      });
    await insertWatch({ agentId: OTHER_ID });

    const claimed = await claimDueThreads(getDb(), [AGENT_ID], 10);
    expect(claimed.map((watch) => watch.id).sort()).toEqual([due.id, silent.id].sort());
    // Claimed threads are not claimed again while the claim is fresh.
    expect(await claimDueThreads(getDb(), [AGENT_ID], 10)).toEqual([]);
  });

  it("splits the due threads between two claimers and takes up abandoned claims", async () => {
    for (let index = 0; index < 6; index += 1) await insertWatch({ minutesQuiet: 11 + index });
    const [first, second] = await Promise.all([
      claimDueThreads(getDb(), [AGENT_ID], 4),
      claimDueThreads(getDb(), [AGENT_ID], 4),
    ]);
    const ids = [...first!, ...second!].map((watch) => watch.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);

    const abandoned = await insertWatch({ claimedAt: new Date(Date.now() - CLAIM_TIMEOUT_MS - 60_000) });
    await insertWatch({ claimedAt: new Date(Date.now() - 60_000) });
    expect((await claimDueThreads(getDb(), [AGENT_ID], 10)).map((watch) => watch.id)).toEqual([abandoned.id]);
  });

  it("respects the limit, oldest activity first", async () => {
    await insertWatch({ minutesQuiet: 11 });
    const oldest = await insertWatch({ minutesQuiet: 30 });
    expect((await claimDueThreads(getDb(), [AGENT_ID], 1)).map((watch) => watch.id)).toEqual([oldest.id]);
    expect(await claimDueThreads(getDb(), [], 5)).toEqual([]);
  });
});

describe("checkThread", () => {
  const person = (userId: string, minutesAgo: number, text: string, micro = 100): SlackThreadMessage => ({
    ts: tsAgo(minutesAgo, micro),
    userId,
    fromBot: false,
    text,
  });

  async function setup(thread: SlackThreadMessage[] | null | Error, result = checkResult()) {
    const people = Array.isArray(thread) ? thread.filter((message) => !message.fromBot) : [];
    const watch = await insertWatch({
      threadTs: Array.isArray(thread) ? thread[0]!.ts : tsAgo(30, 1),
      lastMessageTs: people.at(-1)?.ts ?? tsAgo(11),
    });
    const [claimed] = await claimDueThreads(getDb(), [AGENT_ID], 1);
    expect(claimed?.id).toBe(watch.id);
    const slack = fakeSlack(thread);
    const runCheck = vi.fn(async (_input: ThreadCheckInput) => result);
    const alerts: string[] = [];
    const deps: WatchDeps = {
      db: getDb(),
      slack: slack.port,
      config: () => botConfig(agent()),
      runCheck,
      alert: (_agent, _channel, message) => alerts.push(message),
    };
    return { watch: claimed!, slack, runCheck, alerts, deps };
  }

  it("stores the note before posting it, links the cited refs, then marks the thread as noted", async () => {
    const thread = [
      person("UANNA", 30, "Could the chart export as PDF?", 1),
      person("UBEN", 20, "<@UANNA> customers keep asking for it."),
      person("UANNA", 12, "Agreed."),
    ];
    const { watch, slack, runCheck, deps } = await setup(thread);
    vi.mocked(slack.port.postMessage).mockImplementationOnce(async (message) => {
      // Stored before posting: a restart now never posts the note twice.
      const [row] = await getDb().select().from(exchanges);
      expect(row).toMatchObject({ outcome: "note", answerTs: null });
      const [stored] = await watchRows();
      expect(stored).toMatchObject({ checkedTs: thread[2]!.ts, claimedAt: null, notedAt: null });
      slack.posted.push(message);
      return "1800000000.000200";
    });
    await checkThread(deps, watch);

    expect(runCheck.mock.calls[0]![0].messages).toEqual([
      { author: "person 1", text: "Could the chart export as PDF?" },
      { author: "person 2", text: "@person 1 customers keep asking for it." },
      { author: "person 1", text: "Agreed." },
    ]);
    expect(slack.posted).toEqual([
      {
        channel: CHANNEL,
        threadTs: thread[0]!.ts,
        text: `Export knows only PNG today.\n\n:page_facing_up: <${FILE_URL}|src/export.ts>`,
        autoLinkUrls: false,
        username: "Product Owner",
        iconUrl: null,
      },
    ]);
    const [row] = await getDb().select().from(exchanges);
    expect(row).toMatchObject({
      agentId: AGENT_ID,
      channelId: CHANNEL,
      slackUserId: null,
      messageTs: thread[2]!.ts,
      threadTs: thread[0]!.ts,
      outcome: "note",
      answerTs: "1800000000.000200",
      reason: "A concrete feature request",
      sources: [{ title: "src/export.ts", url: FILE_URL }],
      inputTokens: 80,
    });
    expect(row!.question).toContain("[person 2] @person 1 customers keep asking for it.");
    const [stored] = await watchRows();
    expect(stored!.notedAt).not.toBeNull();
    // Noted: never checked again, even after new messages.
    await getDb()
      .update(threadWatches)
      .set({ lastMessageTs: tsAgo(11, 999) })
      .where(eq(threadWatches.id, watch.id));
    expect(await claimDueThreads(getDb(), [AGENT_ID], 5)).toEqual([]);
  });

  it("records a silent check without posting, and checks again only after new messages", async () => {
    const thread = [person("UANNA", 30, "Lunch at noon?", 1), person("UBEN", 15, "Sure.")];
    const { watch, slack, deps } = await setup(
      thread,
      checkResult({ outcome: "silent", answer: null, citedRefs: [], reason: "Small talk" }),
    );
    await checkThread(deps, watch);
    expect(slack.posted).toEqual([]);
    const [row] = await getDb().select().from(exchanges);
    expect(row).toMatchObject({ outcome: "silent", reason: "Small talk", answer: null, sources: [] });
    expect((await watchRows())[0]).toMatchObject({
      checkedTs: thread[1]!.ts,
      notedAt: null,
      claimedAt: null,
    });
    expect(await claimDueThreads(getDb(), [AGENT_ID], 5)).toEqual([]);
    await getDb()
      .update(threadWatches)
      .set({ lastMessageTs: tsAgo(11, 999) })
      .where(eq(threadWatches.id, watch.id));
    expect(await claimDueThreads(getDb(), [AGENT_ID], 5)).toHaveLength(1);
  });

  it("keeps no texts when the retention is 0", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1)];
    const { watch, deps } = await setup(thread);
    await checkThread({ ...deps, config: () => botConfig(agent(), 0) }, watch);
    const [row] = await getDb().select().from(exchanges);
    expect(row).toMatchObject({
      outcome: "note",
      question: null,
      answer: null,
      reason: null,
      searchQueries: [],
    });
  });

  it("skips threads the bot posted in or was mentioned in, without a model call", async () => {
    for (const thread of [
      [
        person("UANNA", 30, "Could the chart export as PDF?", 1),
        { ts: tsAgo(25), userId: BOT, fromBot: true, text: "An answer" },
        person("UBEN", 12, "Thanks"),
      ],
      [
        person("UANNA", 30, "Could the chart export as PDF?", 1),
        person("UBEN", 12, `<@${BOT}> what do you think?`),
      ],
    ]) {
      await resetDatabase();
      await getDb().insert(agents).values({ id: AGENT_ID, name: "App PO", role: "product_owner" });
      const { watch, slack, runCheck, deps } = await setup(thread);
      await checkThread(deps, watch);
      expect(runCheck).not.toHaveBeenCalled();
      expect(slack.posted).toEqual([]);
      expect((await watchRows())[0]).toMatchObject({ checkedTs: thread.at(-1)!.ts, claimedAt: null });
      expect(await getDb().select().from(exchanges)).toHaveLength(0);
    }
  });

  it("waits when Slack shows a newer message than the watch knows", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1), person("UBEN", 12, "Hmm")];
    const { watch, slack, runCheck, deps } = await setup(thread);
    const newer = tsAgo(2);
    slack.port.threadMessages = vi.fn(async () => [
      ...thread,
      { ts: newer, userId: "UANNA", fromBot: false, text: "Wait" },
    ]);
    await checkThread(deps, watch);
    expect(runCheck).not.toHaveBeenCalled();
    expect((await watchRows())[0]).toMatchObject({ lastMessageTs: newer, checkedTs: null, claimedAt: null });
    expect(await claimDueThreads(getDb(), [AGENT_ID], 5)).toEqual([]);
    expect(QUIET_MS).toBe(10 * 60_000);
  });

  it("posts nothing when the agent answered a mention meanwhile", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1), person("UBEN", 12, "Hmm")];
    const { watch, slack, deps, runCheck } = await setup(thread);
    runCheck.mockImplementationOnce(async () => {
      await getDb()
        .insert(exchanges)
        .values({
          agentId: AGENT_ID,
          channelId: CHANNEL,
          messageTs: tsAgo(1),
          threadTs: thread[0]!.ts,
          outcome: "pending",
        });
      return checkResult();
    });
    await checkThread(deps, watch);
    expect(slack.posted).toEqual([]);
    const notes = await getDb().select().from(exchanges).where(eq(exchanges.messageTs, thread[1]!.ts));
    expect(notes[0]).toMatchObject({ outcome: "silent", reason: "The agent spoke in the thread meanwhile" });
  });

  it("stores and posts nothing when someone wrote during the check", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1), person("UBEN", 12, "Hmm")];
    const { watch, slack, deps, runCheck } = await setup(thread);
    const newer = tsAgo(0);
    runCheck.mockImplementationOnce(async () => {
      await recordThreadActivity(getDb(), agent(), { channel: CHANNEL, ts: newer, thread_ts: thread[0]!.ts });
      return checkResult();
    });
    await checkThread(deps, watch);
    expect(slack.posted).toEqual([]);
    expect(await getDb().select().from(exchanges)).toEqual([]);
    // Checked again once it is quiet.
    expect((await watchRows())[0]).toMatchObject({ lastMessageTs: newer, checkedTs: null, claimedAt: null });
  });

  it("does nothing once another process took the thread over", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1), person("UBEN", 12, "Hmm")];
    const { watch, slack, deps, runCheck } = await setup(thread);
    const takenOver = new Date(watch.claimedAt.getTime() + 1);
    runCheck.mockImplementationOnce(async () => {
      // The claim counted as abandoned, and another process claimed the thread.
      await getDb().update(threadWatches).set({ claimedAt: takenOver }).where(eq(threadWatches.id, watch.id));
      return checkResult();
    });
    await checkThread(deps, watch);
    expect(slack.posted).toEqual([]);
    expect(await getDb().select().from(exchanges)).toEqual([]);
    await releaseClaim(getDb(), watch);
    expect((await watchRows())[0]).toMatchObject({ checkedTs: null, claimedAt: takenOver });
  });

  it("alerts on a model error and posts nothing", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1)];
    const { watch, slack, alerts, deps } = await setup(
      thread,
      checkResult({
        outcome: "error",
        answer: null,
        citedRefs: [],
        error: "The model provider is unavailable",
      }),
    );
    await checkThread(deps, watch);
    expect(slack.posted).toEqual([]);
    expect(alerts).toEqual(["The model provider is unavailable"]);
    const [row] = await getDb().select().from(exchanges);
    expect(row).toMatchObject({
      outcome: "error",
      error: "The model provider is unavailable",
      answerTs: null,
    });
    expect((await watchRows())[0]).toMatchObject({ checkedTs: thread[0]!.ts, notedAt: null });
  });

  it("records a failed post as an error and alerts", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1)];
    const { watch, slack, alerts, deps } = await setup(thread);
    vi.mocked(slack.port.postMessage).mockRejectedValueOnce(new Error("channel_not_found"));
    await checkThread(deps, watch);
    expect(alerts).toEqual(["Could not post the note to Slack"]);
    const [row] = await getDb().select().from(exchanges);
    expect(row).toMatchObject({ outcome: "error", answer: null, error: "Could not post the note to Slack" });
    expect((await watchRows())[0]!.notedAt).toBeNull();
  });

  it("keeps the claim when Slack fails, and settles threads that are gone", async () => {
    const failing = await setup(new Error("ratelimited"));
    await checkThread(failing.deps, failing.watch);
    expect((await watchRows())[0]!.claimedAt).not.toBeNull();
    expect(failing.runCheck).not.toHaveBeenCalled();

    await resetDatabase();
    await getDb().insert(agents).values({ id: AGENT_ID, name: "App PO", role: "product_owner" });
    const gone = await setup(null);
    await checkThread(gone.deps, gone.watch);
    expect((await watchRows())[0]).toMatchObject({ checkedTs: gone.watch.lastMessageTs, claimedAt: null });
  });

  it("settles a thread whose agent stopped watching, without reading it", async () => {
    const thread = [person("UANNA", 30, "Could the chart export as PDF?", 1)];
    const { watch, slack, runCheck, deps } = await setup(thread);
    await checkThread({ ...deps, config: () => botConfig(agent({ watchThreads: false })) }, watch);
    expect(slack.port.threadMessages).not.toHaveBeenCalled();
    expect(runCheck).not.toHaveBeenCalled();
    expect((await watchRows())[0]).toMatchObject({ checkedTs: watch.lastMessageTs, claimedAt: null });
  });
});

describe("maintenance", () => {
  it("deletes the watches of threads older than seven days", async () => {
    await insertWatch({ minutesQuiet: 8 * 24 * 60 });
    const recent = await insertWatch();
    await runMaintenance(getDb());
    expect((await watchRows()).map((row) => row.id)).toEqual([recent.id]);
  });
});

describe("compareTs", () => {
  it("compares Slack timestamps exactly", () => {
    expect(compareTs("1700000000.000100", "1700000000.000099")).toBe(1);
    expect(compareTs("1700000000.1", "1700000000.100000")).toBe(0);
    expect(compareTs("999999999.999999", "1000000000.000000")).toBe(-1);
    expect(compareTs("1700000000000.000001", "1700000000000.000002")).toBe(-1);
  });
});

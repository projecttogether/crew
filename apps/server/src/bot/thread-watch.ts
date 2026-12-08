import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client";
import { exchanges, threadWatches } from "../db/schema";
import type { AgentRuntime, PipelineResult } from "../agent/pipeline";
import { replyFor } from "../agent/reply";
import { cleanSlackText } from "../agent/slack-format";
import {
  runThreadCheck as defaultRunThreadCheck,
  type DiscussionMessage,
  type ThreadCheckInput,
} from "../agent/thread-check";
import { logger } from "../logger";
import type { BotConfig } from "./config-store";
import { PERSON_SUBTYPES, type SlackPort, type SlackThreadMessage } from "./slack-port";

/** A thread is checked once nobody wrote in it for this long. */
export const QUIET_MS = 10 * 60_000;
/** Threads quiet for longer are not checked any more, and their watch is deleted. */
export const MAX_WATCH_AGE_MS = 7 * 24 * 60 * 60_000;
/** A claim older than this counts as abandoned (its bot process stopped). */
export const CLAIM_TIMEOUT_MS = 15 * 60_000;
/** Characters of one message, and of a whole thread, a check reads at most. */
const MAX_MESSAGE_CHARS = 2000;
const MAX_DISCUSSION_CHARS = 40_000;

/** A Slack message timestamp ("1700000000.000100"). */
const TS = /^\d{1,12}\.\d{1,8}$/;

/** Compares two Slack timestamps exactly (Number() loses the last digits). */
export function compareTs(a: string, b: string): number {
  const [aWhole = "", aPart = ""] = a.split(".");
  const [bWhole = "", bPart = ""] = b.split(".");
  const left = aWhole.replace(/^0+(?=\d)/, "");
  const right = bWhole.replace(/^0+(?=\d)/, "");
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  const leftKey = left + aPart.padEnd(8, "0");
  const rightKey = right + bPart.padEnd(8, "0");
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * Whether the agent spoke in a thread, or is about to: it answered a mention
 * there, drafted an issue, posted a note, or handles a message right now.
 */
function agentSpoke(agentId: unknown, channelId: unknown, threadTs: unknown) {
  return sql`exists (
    select 1 from ${exchanges}
    where ${exchanges.agentId} = ${agentId} and ${exchanges.channelId} = ${channelId}
      and (${exchanges.threadTs} = ${threadTs} or ${exchanges.messageTs} = ${threadTs})
      and (${exchanges.outcome} in ('pending', 'answered', 'no_answer', 'drafted', 'note')
        or ${exchanges.answerTs} is not null)
  )`;
}

type ActivityEvent = { channel: string; ts: string; thread_ts?: string };

/**
 * Marks the thread of a person's message as active, for a Product Owner that
 * watches its threads: ids and times only, no text. Called for every message
 * of a person (the handler filtered bots, edits, the bot's own and old ones).
 */
export async function recordThreadActivity(db: Db, agent: AgentRuntime, event: ActivityEvent) {
  if (!agent.watchThreads || !agent.id) return;
  const threadTs = event.thread_ts ?? event.ts;
  if (!TS.test(event.ts) || !TS.test(threadTs)) return;
  await db
    .insert(threadWatches)
    .values({
      agentId: agent.id,
      channelId: event.channel,
      threadTs,
      lastMessageTs: event.ts,
      lastActivityAt: new Date(Number(event.ts) * 1000),
    })
    .onConflictDoUpdate({
      target: [threadWatches.agentId, threadWatches.channelId, threadWatches.threadTs],
      // Events may arrive out of order: keep the newest message.
      set: {
        lastMessageTs: sql`case when excluded.last_message_ts::numeric > ${threadWatches.lastMessageTs}::numeric
          then excluded.last_message_ts else ${threadWatches.lastMessageTs} end`,
        lastActivityAt: sql`greatest(${threadWatches.lastActivityAt}, excluded.last_activity_at)`,
        updatedAt: sql`now()`,
      },
    });
}

/** A thread a bot process claimed for a check. */
export type ClaimedWatch = {
  id: string;
  agentId: string;
  channelId: string;
  threadTs: string;
  lastMessageTs: string;
  /** The claim's time: while the row still has it, the thread is this process's. */
  claimedAt: Date;
};

const interval = (ms: number) => sql`(${ms} * interval '1 millisecond')`;

/**
 * Claims up to `limit` threads that are due for a check: quiet for
 * QUIET_MS, with messages newer than the last check, at most
 * MAX_WATCH_AGE_MS old, not noted, and the agent has not spoken there. Rows
 * another process is claiming are skipped (row locks), and a claim older
 * than CLAIM_TIMEOUT_MS counts as abandoned. Times are the database's (the
 * claim's in milliseconds, so that it compares exactly).
 */
export async function claimDueThreads(db: Db, agentIds: string[], limit: number): Promise<ClaimedWatch[]> {
  if (agentIds.length === 0 || limit <= 0) return [];
  return db.transaction(async (tx) => {
    const due = await tx
      .select({
        id: threadWatches.id,
        agentId: threadWatches.agentId,
        channelId: threadWatches.channelId,
        threadTs: threadWatches.threadTs,
        lastMessageTs: threadWatches.lastMessageTs,
      })
      .from(threadWatches)
      .where(
        and(
          inArray(threadWatches.agentId, agentIds),
          isNull(threadWatches.notedAt),
          sql`${threadWatches.lastActivityAt} <= now() - ${interval(QUIET_MS)}`,
          sql`${threadWatches.lastActivityAt} > now() - ${interval(MAX_WATCH_AGE_MS)}`,
          or(
            isNull(threadWatches.checkedTs),
            sql`${threadWatches.lastMessageTs}::numeric > ${threadWatches.checkedTs}::numeric`,
          ),
          or(
            isNull(threadWatches.claimedAt),
            sql`${threadWatches.claimedAt} < now() - ${interval(CLAIM_TIMEOUT_MS)}`,
          ),
          sql`not ${agentSpoke(threadWatches.agentId, threadWatches.channelId, threadWatches.threadTs)}`,
        ),
      )
      .orderBy(asc(threadWatches.lastActivityAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    const [claim] = await tx
      .update(threadWatches)
      .set({ claimedAt: sql`date_trunc('milliseconds', now())` })
      .where(
        inArray(
          threadWatches.id,
          due.map((watch) => watch.id),
        ),
      )
      .returning({ claimedAt: threadWatches.claimedAt });
    return due.map((watch) => ({ ...watch, claimedAt: claim!.claimedAt! }));
  });
}

/** The watch's row while this process still holds its claim (none once another process took it over). */
const stillClaimed = (watch: Pick<ClaimedWatch, "id" | "claimedAt">) =>
  and(eq(threadWatches.id, watch.id), eq(threadWatches.claimedAt, watch.claimedAt));

/** Gives a claimed thread back unchecked (the bot is stopping): the next look takes it up. */
export async function releaseClaim(db: DbOrTx, watch: Pick<ClaimedWatch, "id" | "claimedAt">) {
  await db.update(threadWatches).set({ claimedAt: null }).where(stillClaimed(watch));
}

/** Marks a thread as checked up to `checkedTs`, and gives up the claim. */
async function settle(db: DbOrTx, watch: ClaimedWatch, checkedTs: string) {
  await db
    .update(threadWatches)
    .set({ checkedTs, claimedAt: null, updatedAt: sql`now()` })
    .where(stillClaimed(watch));
}

/** Deletes the watches of threads quiet for longer than MAX_WATCH_AGE_MS. */
export async function deleteOldWatches(db: Db): Promise<number> {
  const deleted = await db
    .delete(threadWatches)
    .where(lt(threadWatches.lastActivityAt, new Date(Date.now() - MAX_WATCH_AGE_MS)))
    .returning({ id: threadWatches.id });
  return deleted.length;
}

export type WatchDeps = {
  db: Db;
  slack: SlackPort;
  config: () => BotConfig;
  runCheck?: (input: ThreadCheckInput) => Promise<PipelineResult>;
  alert?: (agent: AgentRuntime, channel: string, message: string) => void;
  now?: () => number;
};

/**
 * The people's messages of a thread for the model: authors as "person 1",
 * "person 2", … (also where they are mentioned), Slack markup removed, each
 * message and the whole thread cut to a size (the first message stays: it
 * names the topic).
 */
export function discussionOf(people: SlackThreadMessage[], botUserId: string): DiscussionMessage[] {
  const labels = new Map<string, string>();
  const label = (userId: string) => {
    let name = labels.get(userId);
    if (!name) {
      name = `person ${labels.size + 1}`;
      labels.set(userId, name);
    }
    return name;
  };
  const messages = people
    .map((message) => {
      const author = label(message.userId!);
      const text = message.text.replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (mention, userId: string) =>
        userId === botUserId ? mention : `@${label(userId)}`,
      );
      return { author, text: cleanSlackText(text, botUserId).slice(0, MAX_MESSAGE_CHARS) };
    })
    .filter((message) => message.text !== "");
  let total = messages.reduce((sum, message) => sum + message.text.length, 0);
  while (total > MAX_DISCUSSION_CHARS && messages.length > 2) {
    total -= messages.splice(1, 1)[0]!.text.length;
  }
  return messages;
}

/**
 * Checks a claimed thread: reads it from Slack, skips it without a model
 * call where the agent spoke or was mentioned, otherwise runs the gate and,
 * when it speaks, the note. The outcome is stored (exchange row, watch
 * checked) before the note is posted, so a restart never posts it twice;
 * after posting, the watch is marked as noted. Nothing is stored or posted
 * when another process took the thread over (its claim changed) or someone
 * wrote in it during the check (checked again once it is quiet). The
 * exchange's message ts is the newest person message the check read: never
 * a mention of the bot (a thread with one is skipped), so a note never
 * collides with an answer.
 */
export async function checkThread(deps: WatchDeps, watch: ClaimedWatch): Promise<void> {
  const { db } = deps;
  const current = deps.config();
  const agent = current.agentsByChannel.get(watch.channelId);
  const botUserId = current.slack?.botUserId ?? null;
  if (!botUserId) {
    // Without its own user ID the bot cannot tell its messages: try again later.
    await releaseClaim(db, watch);
    return;
  }
  if (!agent || agent.id !== watch.agentId || !agent.watchThreads) {
    await settle(db, watch, watch.lastMessageTs);
    return;
  }
  let thread: SlackThreadMessage[] | null;
  try {
    thread = await deps.slack.threadMessages(watch.channelId, watch.threadTs);
  } catch (error) {
    // The claim stays: the thread is tried again once it counts as abandoned.
    logger.warn({ err: error, agentId: agent.id, channelId: watch.channelId }, "could not read a thread");
    return;
  }
  if (!thread) {
    await settle(db, watch, watch.lastMessageTs);
    return;
  }
  const people = thread.filter(
    (message) =>
      message.userId !== null &&
      message.userId !== botUserId &&
      !message.fromBot &&
      PERSON_SUBTYPES.has(message.subtype) &&
      TS.test(message.ts),
  );
  const newest = people.at(-1)?.ts;
  const checkedTs = newest && compareTs(newest, watch.lastMessageTs) > 0 ? newest : watch.lastMessageTs;
  const now = deps.now?.() ?? Date.now();
  if (newest && compareTs(newest, watch.lastMessageTs) > 0 && now - Number(newest) * 1000 < QUIET_MS) {
    // A newer message than the watch knows: the thread is not quiet yet.
    await recordThreadActivity(db, agent, {
      channel: watch.channelId,
      ts: newest,
      thread_ts: watch.threadTs,
    });
    await releaseClaim(db, watch);
    return;
  }
  const spoke = thread.some((message) => message.userId === botUserId);
  const mentioned = people.some((message) => message.text.includes(`<@${botUserId}>`));
  const messages = discussionOf(people, botUserId);
  if (spoke || mentioned || messages.length === 0 || !newest) {
    await settle(db, watch, checkedTs);
    return;
  }

  const started = Date.now();
  const result = await (deps.runCheck ?? defaultRunThreadCheck)({ agent, messages });
  const reply = result.outcome === "note" ? replyFor(result, agent, null) : null;
  const keepText = current.settings.retentionDays > 0;
  const transcript = messages.map((message) => `[${message.author}] ${message.text}`).join("\n");
  const cited = result.sources.filter((source) => result.citedRefs.includes(source.ref));

  const stored = await db.transaction(async (tx) => {
    // One check at a time per thread; the agent may have spoken meanwhile (a mention).
    const [latest] = await tx
      .select({ lastMessageTs: threadWatches.lastMessageTs, claimedAt: threadWatches.claimedAt })
      .from(threadWatches)
      .where(eq(threadWatches.id, watch.id))
      .for("update");
    // Another process took the thread over: it is that one's now.
    if (!latest || latest.claimedAt?.getTime() !== watch.claimedAt.getTime()) return "not_claimed";
    // Someone wrote during the check: checked again once the thread is quiet.
    if (compareTs(latest.lastMessageTs, checkedTs) > 0) {
      await releaseClaim(tx, watch);
      return "new_activity";
    }
    const meanwhile = await tx.execute<{ spoke: boolean }>(
      sql`select ${agentSpoke(agent.id, watch.channelId, watch.threadTs)} as spoke`,
    );
    const tooLate = result.outcome === "note" && Boolean(meanwhile.rows[0]?.spoke);
    const outcome = tooLate ? "silent" : result.outcome;
    const reason = tooLate ? "The agent spoke in the thread meanwhile" : result.reason;
    const [row] = await tx
      .insert(exchanges)
      .values({
        agentId: agent.id,
        agentName: agent.name,
        channelId: watch.channelId,
        slackUserId: null,
        messageTs: newest,
        threadTs: watch.threadTs,
        question: keepText ? transcript.slice(0, 4000) : null,
        answer: keepText && outcome === "note" ? (reply?.text ?? null) : null,
        outcome,
        reason: keepText ? reason : null,
        searchQueries: keepText ? result.searchQueries : [],
        sources: outcome === "note" ? cited.map((source) => ({ title: source.title, url: source.url })) : [],
        sourcesFound: result.sourcesFound,
        provider: result.provider,
        model: result.model,
        usedFallback: result.usedFallback,
        error: result.error,
        latencyMs: Date.now() - started,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      })
      .onConflictDoNothing()
      .returning({ id: exchanges.id, outcome: exchanges.outcome });
    await settle(tx, watch, checkedTs);
    return row ?? null;
  });
  if (stored === "not_claimed" || stored === "new_activity") {
    logger.info(
      { agentId: agent.id, channelId: watch.channelId, outcome: stored },
      "dropped the check of a quiet thread",
    );
    return;
  }
  logger.info(
    { agentId: agent.id, channelId: watch.channelId, outcome: stored?.outcome ?? "duplicate" },
    "checked a quiet thread",
  );
  if (result.outcome === "error") deps.alert?.(agent, watch.channelId, result.error ?? "Unknown error");
  if (stored?.outcome !== "note" || !reply?.text) return;

  try {
    const answerTs = await deps.slack.postMessage({
      channel: watch.channelId,
      threadTs: watch.threadTs,
      ...reply,
      username: agent.displayName,
      iconUrl: agent.iconUrl,
    });
    await db
      .update(exchanges)
      .set({ answerTs, latencyMs: Date.now() - started, updatedAt: sql`now()` })
      .where(eq(exchanges.id, stored.id));
    await db
      .update(threadWatches)
      .set({ notedAt: sql`now()` })
      .where(eq(threadWatches.id, watch.id));
  } catch (error) {
    const message = "Could not post the note to Slack";
    logger.error({ err: error, agentId: agent.id, channelId: watch.channelId }, "could not post a note");
    await db
      .update(exchanges)
      .set({ outcome: "error", answer: null, error: message, updatedAt: sql`now()` })
      .where(eq(exchanges.id, stored.id));
    deps.alert?.(agent, watch.channelId, message);
  }
}

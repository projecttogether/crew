import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { issueDrafts } from "../db/schema";
import { getGithubCredentials } from "../core/settings";
import { GithubError } from "../github/client";
import type { GithubAppCredentials } from "../github/app-auth";
import { createIssue as defaultCreateIssue, type IssueKind } from "../github/issues";
import { draftMessage, ISSUE_ACTIONS, issueFooter, type DraftView } from "../agent/issue-drafts";
import { permalink } from "../modules/slack";
import { logger } from "../logger";
import type { BotConfig } from "./config-store";
import type { SlackPort } from "./slack-port";

/** The parts of a `block_actions` payload (a button click) the bot reads. */
export type BlockActions = {
  type: "block_actions";
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; message_ts?: string };
  message?: { ts?: string };
  actions?: { action_id?: string; value?: string }[];
};

export type InteractionDeps = {
  db: Db;
  slack: SlackPort;
  config: () => BotConfig;
  credentials?: () => Promise<GithubAppCredentials | null>;
  createIssue?: typeof defaultCreateIssue;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A draft `creating` for longer than this was interrupted (its process
 * stopped): creating takes far less, every GitHub call is time-limited.
 */
export const STALE_CREATING_MS = 5 * 60_000;

type DraftRow = typeof issueDrafts.$inferSelect;

function view(draft: DraftRow, changes: Partial<DraftView> = {}): DraftView {
  return {
    id: draft.id,
    repository: draft.repository,
    kind: draft.kind as IssueKind,
    title: draft.title,
    body: draft.body,
    status: draft.status as DraftView["status"],
    // A draft with buttons was posted with the GitHub App.
    canCreate: true,
    issueNumber: draft.issueNumber,
    issueUrl: draft.issueUrl,
    actedBy: draft.actedBy,
    errorCode: draft.errorCode,
    ...changes,
  };
}

/** Replaces a draft's message; a failure is logged (the database holds the state). */
async function showDraft(slack: SlackPort, draft: DraftRow, changes: Partial<DraftView> = {}) {
  if (!draft.messageTs) return;
  try {
    await slack.updateMessage({
      channel: draft.channelId,
      ts: draft.messageTs,
      ...draftMessage(view(draft, changes)),
    });
  } catch (error) {
    logger.warn({ err: error, channelId: draft.channelId }, "could not update an issue draft's message");
  }
}

/**
 * A click on a draft's button: Create (or Try again) creates the issue once,
 * Cancel cancels it. The draft must belong to the channel and message the
 * click came from; a draft whose message ts was not stored yet takes the
 * click's. Each step is a conditional update of the draft's status, so a
 * second click or a second bot process does nothing, and the outcome of an
 * attempt is stored only while the draft is still in that attempt. Writes to
 * GitHub only here, after a person's click.
 */
export async function handleInteraction(deps: InteractionDeps, payload: BlockActions): Promise<void> {
  if (payload.type !== "block_actions") return;
  const action = payload.actions?.[0];
  const draftId = action?.value ?? "";
  const kind = Object.entries(ISSUE_ACTIONS).find(([, id]) => id === action?.action_id)?.[0];
  if (!kind || !UUID.test(draftId)) return;
  const userId = payload.user?.id ?? null;
  const channelId = payload.channel?.id ?? payload.container?.channel_id;
  const messageTs = payload.container?.message_ts ?? payload.message?.ts;
  if (!messageTs) return;
  const [draft] = await deps.db.select().from(issueDrafts).where(eq(issueDrafts.id, draftId));
  if (!draft || draft.channelId !== channelId || (draft.messageTs && draft.messageTs !== messageTs)) {
    logger.warn({ channelId }, "ignoring a click on a draft from another channel or message");
    return;
  }
  const keepText = deps.config().settings.retentionDays > 0;
  // With no retention, a draft's texts go as soon as it is done.
  const doneTexts = keepText ? {} : { title: null, body: null, textRemovedAt: sql`now()` };
  // Binds a draft to the click's message when the bot stopped before it stored the message's ts.
  const sameMessage = or(isNull(issueDrafts.messageTs), eq(issueDrafts.messageTs, messageTs));

  if (kind === "cancel") {
    const [cancelled] = await deps.db
      .update(issueDrafts)
      .set({ status: "cancelled", actedBy: userId, messageTs, ...doneTexts, updatedAt: sql`now()` })
      .where(and(eq(issueDrafts.id, draft.id), inArray(issueDrafts.status, ["open", "failed"]), sameMessage))
      .returning();
    if (cancelled) await showDraft(deps.slack, cancelled, { title: draft.title });
    return;
  }

  const from = kind === "retry" ? "failed" : "open";
  if (draft.title === null || draft.body === null) {
    if (draft.status === from) await showDraft(deps.slack, draft);
    return;
  }
  const [claimed] = await deps.db
    .update(issueDrafts)
    .set({
      status: "creating",
      actedBy: userId,
      errorCode: null,
      messageTs,
      // In milliseconds: the attempt's mark (`attempt` below) compares exactly.
      updatedAt: sql`date_trunc('milliseconds', now())`,
    })
    .where(and(eq(issueDrafts.id, draft.id), eq(issueDrafts.status, from), sameMessage))
    .returning();
  if (!claimed) return;
  await showDraft(deps.slack, claimed);
  // The draft while it is still in this attempt (not given up meanwhile by failInterruptedDrafts).
  const attempt = and(
    eq(issueDrafts.id, draft.id),
    eq(issueDrafts.status, "creating"),
    eq(issueDrafts.updatedAt, claimed.updatedAt),
  );

  const current = deps.config();
  const threadLink = permalink(current.slack?.teamUrl ?? null, draft.channelId, draft.threadTs, null);
  try {
    const credentials = await (deps.credentials ?? (() => getGithubCredentials(deps.db)))();
    const issue = await (deps.createIssue ?? defaultCreateIssue)(credentials, draft.repository, {
      kind: draft.kind as IssueKind,
      title: draft.title,
      body: `${draft.body}\n\n${issueFooter(threadLink)}`,
    });
    const [created] = await deps.db
      .update(issueDrafts)
      .set({
        status: "created",
        issueNumber: issue.number,
        issueUrl: issue.url,
        ...doneTexts,
        updatedAt: sql`now()`,
      })
      .where(attempt)
      .returning();
    if (created) {
      logger.info({ channelId: draft.channelId }, "created an issue from a draft");
      await showDraft(deps.slack, created, { title: draft.title });
    } else {
      logger.warn({ channelId: draft.channelId }, "created an issue for a draft that was given up meanwhile");
    }
  } catch (error) {
    const code = error instanceof GithubError ? error.code : "unknown";
    logger.warn({ code, channelId: draft.channelId }, "could not create an issue");
    const [failed] = await deps.db
      .update(issueDrafts)
      .set({ status: "failed", errorCode: code, updatedAt: sql`now()` })
      .where(attempt)
      .returning();
    if (failed) await showDraft(deps.slack, failed);
  }
}

/**
 * Drafts a stopped bot process left in `creating` (for longer than
 * STALE_CREATING_MS, so never a click another process is still completing):
 * they become `failed`, with the hint to check the repository's issues
 * before trying again. Never created again by itself: the issue may exist.
 */
export async function failInterruptedDrafts(db: Db, slack: SlackPort): Promise<number> {
  const failed = await db
    .update(issueDrafts)
    .set({ status: "failed", errorCode: "interrupted", updatedAt: sql`now()` })
    .where(
      and(
        eq(issueDrafts.status, "creating"),
        sql`${issueDrafts.updatedAt} < now() - (${STALE_CREATING_MS} * interval '1 millisecond')`,
      ),
    )
    .returning();
  for (const draft of failed) await showDraft(slack, draft);
  return failed.length;
}

import { sql } from "drizzle-orm";
import type { Actor } from "../auth/principal";
import { getDb, type Tx } from "../db/client";
import { audit, type AuditEntry } from "./audit";

/** The Postgres channel the bot listens on to reload its configuration. */
export const CONFIG_CHANNEL = "crew_config";

/**
 * Saves a change to what the bot uses (agents, providers, knowledge sources,
 * Slack, GitHub, settings) in one transaction: the writes, their audit entry
 * (null when there is nothing to record) and the notice that makes running bot
 * processes reload, which Postgres delivers on commit.
 */
export async function changeConfiguration<T>(
  actor: Actor | null,
  write: (tx: Tx) => Promise<{ value: T; entry: AuditEntry | null }>,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    const { value, entry } = await write(tx);
    if (entry) await audit(tx, actor, entry);
    await tx.execute(sql`select pg_notify(${CONFIG_CHANNEL}, '')`);
    return value;
  });
}

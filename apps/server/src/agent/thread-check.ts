import { z } from "zod";
import { userMessage } from "./model-caller";
import {
  discussionBlock,
  GATE_JSON_SCHEMA,
  gateSystemPrompt,
  NOTE_FINAL_DESCRIPTION,
  NOTE_JSON_SCHEMA,
  noteSystemPrompt,
} from "./prompts";
import type { AgentRuntime, PipelineResult } from "./pipeline";
import { openRepositories } from "./repository-reader";
import { runAgent } from "./run";

/** A message of a thread as a check reads it: its author ("person 1", …) and its text. */
export type DiscussionMessage = { author: string; text: string };

export type ThreadCheckInput = { agent: AgentRuntime; messages: DiscussionMessage[] };

const gateSchema = z.object({ speak: z.boolean(), reason: z.string() });

const noteSchema = z.object({
  status: z.enum(["note", "silent"]),
  note: z.string(),
  citedRefs: z.array(z.string()),
});

/**
 * A Product Owner's look at a thread that went quiet, unasked: one model
 * call (the gate, with the context files and the thread, no tools) decides
 * whether a note would add something; only then the tool loop writes the
 * note, or decides to stay silent after all. Outcomes: `note`, `silent` or
 * `error`; the posted links come from the cited refs (`replyFor`).
 */
export function runThreadCheck(input: ThreadCheckInput): Promise<PipelineResult> {
  const { agent, messages } = input;

  return runAgent(agent, "thread check", async (run) => {
    const { caller, result, timed, cited } = run;
    const { reader, discussion, gate } = await timed("triageMs", async () => {
      const reader = await openRepositories(run);
      const discussion = discussionBlock(messages);
      const gate = await caller.call(
        {
          system: gateSystemPrompt(agent.instructions, reader.product),
          messages: [userMessage(`${reader.contextBlock}\n\n${discussion}`, [])],
          schemaName: "gate",
          jsonSchema: GATE_JSON_SCHEMA,
        },
        gateSchema,
      );
      return { reader, discussion, gate };
    });
    result.reason = gate.reason.trim().slice(0, 500) || null;
    if (!gate.speak) {
      result.outcome = "silent";
      return;
    }

    if (agent.sources.length > 0) {
      // As for a mention: the newest message is the query.
      await timed("searchMs", () => reader.searchKnowledge(messages.at(-1)?.text ?? ""));
    }
    const { value } = await timed("answerMs", () =>
      reader.ask({
        system: noteSystemPrompt,
        conversation: discussion,
        images: [],
        final: { description: NOTE_FINAL_DESCRIPTION, inputSchema: NOTE_JSON_SCHEMA, schema: noteSchema },
      }),
    );
    if (value.status === "note" && value.note.trim() !== "") {
      result.outcome = "note";
      result.answer = value.note;
      result.citedRefs = cited(value.citedRefs);
    } else {
      result.outcome = "silent";
    }
  });
}

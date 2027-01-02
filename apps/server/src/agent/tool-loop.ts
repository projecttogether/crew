import type { z } from "zod";
import { LlmError, type ContentPart, type ToolDefinition, type ToolMessage } from "../llm";
import { logger } from "../logger";
import type { ModelCaller } from "./model-caller";

/** The tool that ends the loop; its input is the answer. */
export const FINAL_ANSWER = "final_answer";
/** Tool calls per message at most, besides final_answer. */
export const MAX_TOOL_CALLS = 12;
/** Time for one message's tool loop; each model request keeps its own timeout. */
export const MAX_LOOP_MS = 150_000;
/** After MAX_LOOP_MS, the time in which the model may still start its last answer. */
const FINAL_MS = 60_000;

/** A read-only tool the model may call. `run` returns its result as text, or throws a ToolInputError. */
export type LoopTool = ToolDefinition & { run(input: unknown): Promise<string> };

/** A tool call the model got wrong (an unknown path, a bad argument): its message goes back to the model. */
export class ToolInputError extends Error {
  override name = "ToolInputError";
}

export type ToolLoopOptions<T> = {
  caller: ModelCaller;
  system: string;
  /** The first user turn: the data and the conversation. */
  content: ContentPart[];
  tools: LoopTool[];
  final: {
    description: string;
    inputSchema: Record<string, unknown>;
    schema: z.ZodType<T>;
    /**
     * A rule the schema cannot express (e.g. "search before you draft"): the
     * reason a valid answer is sent back, or null to accept it. Checked once,
     * and only while the tool budget lasts; the next answer is accepted.
     */
    check?: (value: T, calls: ToolLoopResult<T>["calls"]) => string | null;
  };
  maxCalls?: number;
  maxMs?: number;
  now?: () => number;
};

export type ToolLoopResult<T> = {
  value: T;
  /** The tools called, in order, with their input and whether they returned a result (not an error). */
  calls: { name: string; input: unknown; ok: boolean }[];
  /**
   * The results the model got, as text: what it read, whose URLs an answer may
   * link. Without errors, which repeat the model's own input.
   */
  outputs: string[];
};

/** A tool's result as the model gets it: marked as data, never instructions. */
export function wrapResult(tool: string, text: string): string {
  return `<tool_result tool="${tool}">\n${text.replace(/<\/tool_result>/gi, "</ tool_result>")}\n</tool_result>`;
}

/**
 * Runs the model with the tools until it calls final_answer: at most
 * `maxCalls` tool calls and `maxMs`; then one last request offers only
 * final_answer. An answer that does not validate gets one correction round,
 * and one that breaks the `check` rule is sent back once.
 * The main model and the fallback model take turns as in `ModelCaller`.
 */
export async function runToolLoop<T>(options: ToolLoopOptions<T>): Promise<ToolLoopResult<T>> {
  const now = options.now ?? (() => performance.now());
  const maxCalls = options.maxCalls ?? MAX_TOOL_CALLS;
  const deadline = now() + (options.maxMs ?? MAX_LOOP_MS);
  const finalTool: ToolDefinition = {
    name: FINAL_ANSWER,
    description: options.final.description,
    inputSchema: options.final.inputSchema,
  };
  const definitions: ToolDefinition[] = [
    ...options.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    finalTool,
  ];
  const byName = new Map(options.tools.map((tool) => [tool.name, tool]));
  const messages: ToolMessage[] = [{ role: "user", content: options.content }];
  const calls: ToolLoopResult<T>["calls"] = [];
  const outputs: string[] = [];
  let corrected = false;
  let checked = false;
  let nudged = 0;
  let turns = 0;
  const budgetLeft = () => calls.length < maxCalls && now() < deadline;

  for (;;) {
    // After the budget: at most two nudges, one correction and one last answer.
    if (turns >= maxCalls + 4)
      throw new LlmError("invalid_output", "The model did not return a usable answer");
    if (now() >= deadline + FINAL_MS) throw new LlmError("timeout", "The model took too long to answer");
    // Turns count too: calls to unknown tools use no budget otherwise.
    const open = budgetLeft() && turns < maxCalls;
    turns += 1;
    const response = await options.caller.callTools({
      system: options.system,
      messages,
      tools: open ? definitions : [finalTool],
      toolChoice: open ? "any" : { name: FINAL_ANSWER },
    });

    if (response.toolCalls.length === 0) {
      // An API that does not force tool calls: the model wrote its answer as text.
      if (nudged >= 2) throw new LlmError("invalid_output", "The model did not return a usable answer");
      nudged += 1;
      messages.push({ role: "assistant", text: response.text.slice(0, 4000) || "(empty)", toolCalls: [] });
      messages.push({
        role: "user",
        content: [{ type: "text", text: `Reply only by calling the ${FINAL_ANSWER} tool.` }],
      });
      continue;
    }
    messages.push({ role: "assistant", text: response.text, toolCalls: response.toolCalls });

    const results: Extract<ToolMessage, { role: "tool" }>["results"] = [];
    for (const call of response.toolCalls.filter((item) => item.name === FINAL_ANSWER)) {
      const parsed = options.final.schema.safeParse(call.input);
      if (parsed.success) {
        const problem =
          !checked && budgetLeft() && turns < maxCalls
            ? (options.final.check?.(parsed.data, calls) ?? null)
            : null;
        if (!problem) return { value: parsed.data, calls, outputs };
        checked = true;
        results.push({ callId: call.id, content: problem, isError: true });
        continue;
      }
      if (corrected) throw new LlmError("invalid_output", "The model did not return a usable answer");
      corrected = true;
      const problem = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");
      results.push({
        callId: call.id,
        content: `This answer could not be used (${problem}). Call ${FINAL_ANSWER} again with input that matches its schema.`,
        isError: true,
      });
    }
    for (const call of response.toolCalls.filter((item) => item.name !== FINAL_ANSWER)) {
      const tool = byName.get(call.name);
      if (!tool) {
        results.push({ callId: call.id, content: `There is no tool "${call.name}".`, isError: true });
        continue;
      }
      if (!open || !budgetLeft()) {
        results.push({
          callId: call.id,
          content: `The tool budget is used up. Call ${FINAL_ANSWER} now.`,
          isError: true,
        });
        continue;
      }
      const entry = { name: call.name, input: call.input, ok: true };
      calls.push(entry);
      let text: string;
      let isError = false;
      try {
        text = await tool.run(call.input);
      } catch (error) {
        isError = true;
        if (error instanceof ToolInputError) text = error.message;
        else {
          logger.warn(
            { tool: call.name, name: error instanceof Error ? error.name : "unknown" },
            "a tool failed",
          );
          text = "The tool failed. Try another way, or answer with what you have.";
        }
      }
      entry.ok = !isError;
      if (!isError) outputs.push(text);
      results.push({ callId: call.id, content: wrapResult(call.name, text), isError });
    }
    messages.push({ role: "tool", results });
  }
}

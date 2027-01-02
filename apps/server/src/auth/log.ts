import { isFailedQuery, logger } from "../logger";

/** Without the query of a URL, which can hold a sign-in's state or code. */
const withoutUrlQueries = (text: string) => text.replace(/\?\S*/g, "?…");

/**
 * The sign-in library's log, written by the app's logger. The library prints
 * errors whole to the console: a failed database query with its values
 * (session tokens, the provider's tokens, IP addresses), a refused sign-in
 * with its state. Here a failed query goes to `logger`, which keeps the
 * values out (`serializeError`); of other errors only the name and message
 * stay. Warnings at most: unexpected errors also reach the app's error
 * handler (http/app.ts), which reports them.
 */
export function authLog(
  level: "debug" | "info" | "warn" | "error",
  message: unknown,
  ...details: unknown[]
): void {
  const error = [message, ...details].find((value) => value instanceof Error);
  const text = typeof message === "string" ? message.split("Failed query:")[0]!.trim() : "";
  logger[level === "error" ? "warn" : level](
    {
      component: "sign-in",
      ...(isFailedQuery(error)
        ? { err: error }
        : error
          ? { reason: withoutUrlQueries(`${error.name}: ${error.message}`) }
          : {}),
    },
    withoutUrlQueries(text) || "sign-in failed",
  );
}

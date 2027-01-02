// Without zod, so that the web app's first load can use the list without it.

/**
 * headline: the message only named a topic; the agent waits for the request
 * in its thread. note: a Product Owner added a note to a thread that went
 * quiet, unasked. drafted: a Product Owner posted an issue draft on request.
 */
export const OUTCOMES = [
  "pending",
  "answered",
  "silent",
  "headline",
  "no_answer",
  "error",
  "note",
  "drafted",
] as const;

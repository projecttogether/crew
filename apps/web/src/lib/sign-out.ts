/**
 * Ends the session (Better Auth's `/api/auth/sign-out`). A plain request
 * instead of the sign-in library, which loads on demand: signing out must also
 * work in a tab from before a deploy, whose files are gone. When the request
 * fails, the sign-in page finds the session and goes back to the app.
 */
export async function signOut(): Promise<void> {
  await fetch("/api/auth/sign-out", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).catch(() => undefined);
}

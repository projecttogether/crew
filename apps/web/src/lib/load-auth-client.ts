/**
 * The sign-in library, loaded when someone signs in: no page needs it to
 * show. A tab from before a deploy no longer finds the file; reloading the
 * page gets the new version.
 */
export async function loadAuthClient() {
  try {
    return (await import("./auth-client")).authClient;
  } catch {
    window.location.reload();
    return new Promise<never>(() => undefined);
  }
}

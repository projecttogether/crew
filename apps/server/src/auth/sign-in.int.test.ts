import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { accounts, sessions, users } from "../db/schema";
import { createApp } from "../http/app";
import { logger, serializeError } from "../logger";
import { createUser, resetDatabase } from "../test/helpers";

const ISSUER = process.env.OIDC_ISSUER!;
const ORIGIN = "http://localhost:3000";

/** An OpenID Connect provider that signs in the person with `email`. */
function stubProvider(email: string) {
  const json = (body: unknown) => Response.json(body);
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/auth`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
        end_session_endpoint: `${ISSUER}/logout`,
      });
    }
    if (url === `${ISSUER}/token`)
      return json({ access_token: "access", refresh_token: "refresh", token_type: "Bearer" });
    if (url === `${ISSUER}/userinfo`)
      return json({ id: email, sub: email, email, email_verified: true, name: "A" });
    return new Response(null, { status: 404 });
  });
}

/** The sign-in through the provider; returns the callback's response. */
async function signInResponse(body: Record<string, unknown>): Promise<Response> {
  const app = createApp();
  const start = await app.request("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ provider: "oidc", callbackURL: "/", errorCallbackURL: "/sign-in", ...body }),
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const cookie = start.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const state = new URL(url).searchParams.get("state")!;
  return app.request(
    `/api/auth/callback/oidc?code=code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(ISSUER)}`,
    { headers: { cookie } },
  );
}

/** The sign-in; returns where the callback sends the browser. */
const signIn = async (body: Record<string, unknown>) =>
  (await signInResponse(body)).headers.get("location") ?? "";

beforeEach(resetDatabase);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sign-in", () => {
  it("lets in a person an admin added", async () => {
    await createUser("editor", "eddie@example.org");
    stubProvider("eddie@example.org");
    expect(await signIn({})).toBe("/");
    expect(await getDb().select().from(sessions)).toHaveLength(1);
  });

  it("stores none of the provider's tokens, and removes those of earlier sign-ins", async () => {
    await createUser("editor", "eddie@example.org");
    stubProvider("eddie@example.org");
    const none = { accountId: "eddie@example.org", accessToken: null, refreshToken: null, idToken: null };
    expect(await signIn({})).toBe("/");
    expect(await getDb().select().from(accounts)).toMatchObject([none]);

    await getDb().update(accounts).set({ accessToken: "old", refreshToken: "old", idToken: "old" });
    expect(await signIn({})).toBe("/");
    expect(await getDb().select().from(accounts)).toMatchObject([none]);
    expect(await getDb().select().from(sessions)).toHaveLength(2);
  });

  it("keeps a session alive and ends it without the provider's tokens", async () => {
    await createUser("editor", "eddie@example.org");
    stubProvider("eddie@example.org");
    const app = createApp();
    const cookie = (await signInResponse({})).headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const session = async () => {
      const path = "/api/auth/get-session?disableCookieCache=true";
      return (await app.request(path, { headers: { cookie } })).json();
    };
    expect(await session()).toMatchObject({ user: { email: "eddie@example.org" } });

    // Two days old: due for its daily renewal to seven days.
    const day = 24 * 60 * 60_000;
    await getDb()
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() + 5 * day) });
    expect(await session()).toMatchObject({ user: { email: "eddie@example.org" } });
    const [renewed] = await getDb().select().from(sessions);
    expect(renewed!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * day);

    const signOut = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: "{}",
    });
    expect(signOut.status).toBe(200);
    expect(await getDb().select().from(sessions)).toHaveLength(0);
    expect(await session()).toBeNull();
  });

  it("refuses a person nobody added, also when the request asks to sign up", async () => {
    stubProvider("olga@example.org");
    expect(await signIn({ requestSignUp: true })).toContain("error=signup_disabled");
    expect(await getDb().select().from(users)).toHaveLength(0);
    expect(await getDb().select().from(sessions)).toHaveLength(0);
  });

  it.each(["accounts", "sessions"])("logs a failed query on %s without its values", async (table) => {
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(" "));
      });
    }
    for (const level of ["warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation(((fields: { err?: unknown }, message: string) => {
        logged.push(JSON.stringify({ ...fields, err: fields.err && serializeError(fields.err), message }));
      }) as never);
    }
    await createUser("editor", "eddie@example.org");
    stubProvider("eddie@example.org");
    await getDb().execute(sql.raw(`alter table ${table} rename to ${table}_gone`));
    let response: Response;
    try {
      response = await signInResponse({});
    } finally {
      await getDb().execute(sql.raw(`alter table ${table}_gone rename to ${table}`));
    }
    expect(response.headers.getSetCookie().join()).not.toContain("crew.session_token=");
    const text = logged.join("\n");
    // No value of the query is there; the query and the database's code are.
    expect(text).not.toMatch(/params:|eddie@example\.org|127\.0\.0\.1/);
    expect(text).toContain(table);
    expect(text).toContain("42P01");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { sessions, users } from "../db/schema";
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
      });
    }
    if (url === `${ISSUER}/token`) return json({ access_token: "access", token_type: "Bearer" });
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

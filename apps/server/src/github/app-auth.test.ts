import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import {
  appJwt,
  clearInstallationTokensForTests,
  installationToken,
  keyFingerprint,
  parsePrivateKey,
} from "./app-auth";
import type { GithubError } from "./client";
import { testAppKey } from "../test/github";

const { privateKey, publicKey } = testAppKey();
const credentials = { appId: "123456", privateKey };

type Call = { url: string; method: string; headers: Headers; body: unknown };
let calls: Call[];

function stub(routes: Record<string, (call: Call) => Response>) {
  calls = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = Object.entries(routes).find(([key]) => `${call.method} ${call.url}` === key);
    return route ? route[1](call) : new Response("{}", { status: 404 });
  });
}

beforeEach(() => clearInstallationTokensForTests());
afterEach(() => vi.unstubAllGlobals());

describe("the App's JWT", () => {
  it("is signed with RS256, issued a minute ago and valid for nine minutes", () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    const [header, payload, signature] = appJwt(credentials, now).split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
      iss: "123456",
    });
    const valid = verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      createPublicKey(publicKey),
      Buffer.from(signature!, "base64url"),
    );
    expect(valid).toBe(true);
  });

  it("refuses a key that is not an RSA key, without quoting it", () => {
    const { privateKey: ecKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    for (const key of [ecKey, "-----BEGIN RSA PRIVATE KEY-----\nnot a key\n-----END RSA PRIVATE KEY-----"]) {
      const error = (() => {
        try {
          parsePrivateKey(key);
        } catch (caught) {
          return caught as GithubError;
        }
      })();
      expect(error).toMatchObject({ code: "invalid_key" });
      expect(error?.message).not.toContain("not a key");
    }
  });

  it("names the key by the fingerprint GitHub shows", () => {
    expect(keyFingerprint(privateKey)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}=$/);
    expect(keyFingerprint(privateKey)).toBe(keyFingerprint(privateKey));
  });
});

describe("installation tokens", () => {
  const expires = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  it("asks for one repository and the permissions needed, and caches the token", async () => {
    stub({
      "GET https://api.github.com/repos/example-org/app/installation": () => Response.json({ id: 77 }),
      "POST https://api.github.com/app/installations/77/access_tokens": () =>
        Response.json({ token: "installation-token-1", expires_at: expires(60) }, { status: 201 }),
    });
    const token = await installationToken(credentials, "example-org", "app", { contents: "read" });
    expect(token).toBe("installation-token-1");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers.get("authorization")).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(calls[0]!.headers.get("user-agent")).toBe("crew");
    expect(calls[0]!.headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(calls[1]!.body).toEqual({ repositories: ["app"], permissions: { contents: "read" } });

    expect(await installationToken(credentials, "example-org", "app", { contents: "read" })).toBe(
      "installation-token-1",
    );
    expect(calls).toHaveLength(2);
    // Other permissions get their own token.
    await installationToken(credentials, "example-org", "app", { issues: "read" });
    expect(calls).toHaveLength(4);
  });

  it("gets a new token five minutes before the old one expires", async () => {
    let issued = 0;
    stub({
      "GET https://api.github.com/repos/example-org/app/installation": () => Response.json({ id: 77 }),
      "POST https://api.github.com/app/installations/77/access_tokens": () =>
        Response.json({ token: `token-${++issued}`, expires_at: expires(4) }, { status: 201 }),
    });
    expect(await installationToken(credentials, "example-org", "app", { contents: "read" })).toBe("token-1");
    expect(await installationToken(credentials, "example-org", "app", { contents: "read" })).toBe("token-2");
  });

  it("says when the App is not installed on the repository", async () => {
    stub({});
    await expect(
      installationToken(credentials, "example-org", "app", { contents: "read" }),
    ).rejects.toMatchObject({
      code: "not_installed",
      message: "The GitHub App is not installed on example-org/app",
    });
  });

  it("names rejected credentials and rate limits without GitHub's response", async () => {
    stub({
      "GET https://api.github.com/repos/example-org/app/installation": () =>
        new Response('{"message":"secret detail"}', { status: 401 }),
    });
    const error = (await installationToken(credentials, "example-org", "app", { contents: "read" }).then(
      () => null,
      (caught: unknown) => caught,
    )) as GithubError;
    expect(error).toMatchObject({ code: "authentication" });
    expect(error.message).not.toContain("secret detail");
    stub({
      "GET https://api.github.com/repos/example-org/app/installation": () =>
        new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    });
    await expect(
      installationToken(credentials, "example-org", "app", { contents: "read" }),
    ).rejects.toMatchObject({
      code: "rate_limited",
    });
  });
});

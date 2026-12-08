import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearInstallationTokensForTests } from "./app-auth";
import { createIssue } from "./issues";
import { testAppKey } from "../test/github";

const credentials = { appId: "123456", privateKey: testAppKey().privateKey };
const INSTALLATION = "GET https://api.github.com/repos/example-org/app/installation";
const TOKEN = "POST https://api.github.com/app/installations/77/access_tokens";
const ISSUES = "POST https://api.github.com/repos/example-org/app/issues";

type Call = { key: string; authorization: string | null; body: unknown };
let calls: Call[];

function stub(routes: Record<string, () => Response>) {
  calls = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({
      key,
      authorization: new Headers(init?.headers).get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return routes[key]?.() ?? new Response("{}", { status: 404 });
  });
}

const installed = {
  [INSTALLATION]: () => Response.json({ id: 77 }),
  [TOKEN]: () =>
    Response.json(
      { token: "write-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      { status: 201 },
    ),
};

beforeEach(() => clearInstallationTokensForTests());
afterEach(() => vi.unstubAllGlobals());

describe("createIssue", () => {
  it("creates the issue with a token for that repository that may write issues, labeled by kind", async () => {
    stub({
      ...installed,
      [ISSUES]: () =>
        Response.json(
          { number: 42, html_url: "https://github.com/example-org/app/issues/42" },
          { status: 201 },
        ),
    });
    const issue = { title: "Export the chart", body: "## Problem\n…", kind: "feature" as const };
    expect(await createIssue(credentials, "example-org/app", issue)).toEqual({
      number: 42,
      url: "https://github.com/example-org/app/issues/42",
    });
    expect(calls.map((call) => call.key)).toEqual([INSTALLATION, TOKEN, ISSUES]);
    expect(calls[1]!.body).toEqual({
      repositories: ["app"],
      permissions: { issues: "write", metadata: "read" },
    });
    expect(calls[2]!.authorization).toBe("Bearer write-token");
    expect(calls[2]!.body).toEqual({
      title: "Export the chart",
      body: "## Problem\n…",
      labels: ["enhancement"],
    });

    for (const [kind, label] of [
      ["bug", "bug"],
      ["documentation", "documentation"],
    ] as const) {
      await createIssue(credentials, "example-org/app", { ...issue, kind });
      expect(calls.at(-1)!.body).toMatchObject({ labels: [label] });
    }
  });

  it("needs the GitHub App, installed on the repository", async () => {
    stub({});
    await expect(
      createIssue(null, "example-org/app", { title: "t", body: "b", kind: "bug" }),
    ).rejects.toMatchObject({
      code: "not_configured",
    });
    expect(calls).toHaveLength(0);
    await expect(
      createIssue(credentials, "example-org/app", { title: "t", body: "b", kind: "bug" }),
    ).rejects.toMatchObject({ code: "not_installed" });
  });

  it("names a missing permission an admin can grant, without GitHub's response", async () => {
    stub({
      [INSTALLATION]: () => Response.json({ id: 77 }),
      [TOKEN]: () => new Response('{"message":"internal detail"}', { status: 422 }),
    });
    const refused = createIssue(credentials, "example-org/app", { title: "t", body: "b", kind: "bug" });
    await expect(refused).rejects.toMatchObject({
      code: "authentication",
      message: expect.stringContaining("issues: write"),
    });
    await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining("internal detail") });

    stub({ ...installed, [ISSUES]: () => new Response("{}", { status: 403 }) });
    await expect(
      createIssue(credentials, "example-org/app", { title: "t", body: "b", kind: "bug" }),
    ).rejects.toMatchObject({ code: "authentication" });
  });

  it("sends the request once, also when GitHub does not answer in time", async () => {
    stub({
      ...installed,
      [ISSUES]: () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    });
    await expect(
      createIssue(credentials, "example-org/app", { title: "t", body: "b", kind: "bug" }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(calls.filter((call) => call.key === ISSUES)).toHaveLength(1);
  });
});

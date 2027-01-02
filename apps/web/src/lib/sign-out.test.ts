import { afterEach, expect, it, vi } from "vitest";
import { signOut } from "./sign-out";

afterEach(() => vi.unstubAllGlobals());

it("ends the session with a plain request", async () => {
  const fetchMock = vi.fn(async () => new Response('{"success":true}'));
  vi.stubGlobal("fetch", fetchMock);
  await signOut();
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/auth/sign-out",
    expect.objectContaining({ method: "POST", credentials: "same-origin" }),
  );
});

it("goes on to the sign-in page when the request fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  await expect(signOut()).resolves.toBeUndefined();
});

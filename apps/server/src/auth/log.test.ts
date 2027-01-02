import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger";
import { authLog } from "./log";

afterEach(() => vi.restoreAllMocks());

describe("authLog", () => {
  it("keeps an error's details and the queries of URLs out", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    authLog(
      "error",
      "Failed to parse state",
      Object.assign(new Error("State mismatch"), { details: { state: "secret" } }),
    );
    authLog("error", "Invalid callbackURL: https://evil.example.org/?code=secret");
    expect(warn.mock.calls).toEqual([
      [{ component: "sign-in", reason: "Error: State mismatch" }, "Failed to parse state"],
      [{ component: "sign-in" }, "Invalid callbackURL: https://evil.example.org/?…"],
    ]);
  });
});
